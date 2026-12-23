/**
 * M5 S12 fulfilment workflows (ADR-0031 S12 addendum; plan D12). They are the ONLY writers of the release marker, and they create,
 * ship and deliver a Medusa fulfilment only through Medusa's own workflows.
 *
 * Mechanism, verified on 2.23.1: `createOrderFulfillmentWorkflow` and `createOrderShipmentWorkflow` take no lock, and a lock step inside
 * a nested workflow is skipped (`markOrderFulfillmentAsDeliveredWorkflow` has one), so each workflow here takes the order lock itself
 * and every decision is made from an order read under that lock. The marker is written before the fulfilment because the S6 guard on
 * `fulfillmentCreated` refuses a guarded order without it; if the fulfilment then fails, compensation puts the old marker back. Medusa
 * MERGES metadata by top-level key and removes a key set to "": so only the marker key is ever written, and no other key can be lost.
 *
 * Settings (channel map, lock times) are resolved inside the steps from the container and never enter workflow input or output.
 */
import { createStep, createWorkflow, StepResponse, transform, when, WorkflowResponse } from "@medusajs/framework/workflows-sdk";
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils";
import { acquireLockStep, createOrderFulfillmentWorkflow, createOrderShipmentWorkflow, markOrderFulfillmentAsDeliveredWorkflow, releaseLockStep } from "@medusajs/medusa/core-flows";
import { RELEASE_MARKER_KEY, type ReleaseMarker } from "./commerce-guards";
import { FULFILMENT_ORDER_FIELDS, FULFILMENT_RELEASE_KEY, planDeliver, planRead, planRelease, planShip, type ReleasePlan, type StepPlan } from "./fulfilment-rules";
import type { FulfilmentCommandV1 } from "./fulfilment-signature";
import { resolvePersonalizationSettings } from "./personalization-settings";

type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown> }): Promise<{ data: unknown[] }> };
type Resolver = { resolve<T>(key: string, options?: { allowUnregistered?: boolean }): T };
export async function loadFulfilmentOrder(container: Resolver, orderId: string): Promise<Record<string, unknown> | undefined> {
  const { data } = await container.resolve<Query>(ContainerRegistrationKeys.QUERY).graph({ entity: "order", fields: [...FULFILMENT_ORDER_FIELDS], filters: { id: orderId } });
  return data[0] as Record<string, unknown> | undefined;
}
export async function readFulfilment(container: Resolver, command: FulfilmentCommandV1) {
  const settings = resolvePersonalizationSettings(container);
  return planRead(await loadFulfilmentOrder(container, command.medusaOrderId), command, settings.channelForStorefront);
}

/** Lock arguments come from settings; the step fails closed before any lock is taken when settings are absent. */
const orderLockStep = createStep("vynvori-fulfilment-lock-args", async (input: { orderId: string }, { container }) => {
  const settings = resolvePersonalizationSettings(container);
  return new StepResponse({ key: input.orderId, timeout: settings.lockTimeoutSeconds, ttl: settings.lockTtlSeconds });
});

type ReleaseCommand = Extract<FulfilmentCommandV1, { command: "release" }>;
type ShipCommand = Extract<FulfilmentCommandV1, { command: "ship" }>;
type DeliverCommand = Extract<FulfilmentCommandV1, { command: "deliver" }>;

const planReleaseStep = createStep("vynvori-plan-fulfilment-release", async (command: ReleaseCommand, { container }) => {
  const settings = resolvePersonalizationSettings(container);
  return new StepResponse<ReleasePlan>(planRelease(await loadFulfilmentOrder(container, command.medusaOrderId), command, settings.channelForStorefront, new Date()));
});

type OrderModule = { updateOrders(id: string, data: { metadata: Record<string, unknown> }): Promise<unknown> };
const writeReleaseMarkerStep = createStep("vynvori-write-release-marker",
  async (input: { orderId: string; marker: ReleaseMarker; previousMarker: ReleaseMarker | null }, { container }) => {
    await container.resolve<OrderModule>(Modules.ORDER).updateOrders(input.orderId, { metadata: { [RELEASE_MARKER_KEY]: input.marker } });
    return new StepResponse(undefined, { orderId: input.orderId, previousMarker: input.previousMarker });
  },
  async (undo, { container }) => {
    if (undo) await container.resolve<OrderModule>(Modules.ORDER).updateOrders(undo.orderId, { metadata: { [RELEASE_MARKER_KEY]: undo.previousMarker ?? "" } });
  });

export const releaseFulfilmentWorkflow = createWorkflow("vynvori-release-fulfilment", function (input: ReleaseCommand) {
  acquireLockStep(orderLockStep(transform({ input }, ({ input }) => ({ orderId: input.medusaOrderId }))));
  const plan = planReleaseStep(input);
  when("vynvori-fulfilment-is-new", { plan }, ({ plan }) => plan.kind === "create").then(() => {
    writeReleaseMarkerStep(transform({ input, plan }, ({ input, plan }) => {
      if (plan.kind !== "create") throw new Error("Unexpected plan");
      return { orderId: input.medusaOrderId, marker: plan.marker, previousMarker: plan.previousMarker };
    }));
    createOrderFulfillmentWorkflow.runAsStep({ input: transform({ input, plan }, ({ input, plan }) => {
      if (plan.kind !== "create") throw new Error("Unexpected plan");
      return { order_id: input.medusaOrderId, items: [{ id: input.medusaLineItemId, quantity: plan.quantity }], metadata: { [FULFILMENT_RELEASE_KEY]: input.releaseId } };
    }) });
  });
  releaseLockStep(transform({ input }, ({ input }) => ({ key: input.medusaOrderId })));
  return new WorkflowResponse(plan);
});

const planShipStep = createStep("vynvori-plan-fulfilment-ship", async (command: ShipCommand, { container }) => {
  const settings = resolvePersonalizationSettings(container);
  return new StepResponse<StepPlan>(planShip(await loadFulfilmentOrder(container, command.medusaOrderId), command, settings.channelForStorefront, new Date()));
});
export const shipFulfilmentWorkflow = createWorkflow("vynvori-ship-fulfilment", function (input: ShipCommand) {
  acquireLockStep(orderLockStep(transform({ input }, ({ input }) => ({ orderId: input.medusaOrderId }))));
  const plan = planShipStep(input);
  when("vynvori-fulfilment-not-shipped", { plan }, ({ plan }) => plan.kind === "run").then(() => {
    createOrderShipmentWorkflow.runAsStep({ input: transform({ input, plan }, ({ input, plan }) => {
      if (plan.kind !== "run") throw new Error("Unexpected plan");
      // Medusa requires both URLs as text. No carrier is chosen, so none is invented: they stay empty.
      // `items` is a required field that 2.23.1 only checks for membership: it takes the shipped quantity from the fulfilment itself.
      return { order_id: input.medusaOrderId, fulfillment_id: plan.fulfillmentId, items: [{ id: input.medusaLineItemId, quantity: 1 }],
        labels: [{ tracking_number: input.trackingRef, tracking_url: "", label_url: "" }] };
    }) });
  });
  releaseLockStep(transform({ input }, ({ input }) => ({ key: input.medusaOrderId })));
  return new WorkflowResponse(plan);
});

const planDeliverStep = createStep("vynvori-plan-fulfilment-deliver", async (command: DeliverCommand, { container }) => {
  const settings = resolvePersonalizationSettings(container);
  return new StepResponse<StepPlan>(planDeliver(await loadFulfilmentOrder(container, command.medusaOrderId), command, settings.channelForStorefront));
});
export const deliverFulfilmentWorkflow = createWorkflow("vynvori-deliver-fulfilment", function (input: DeliverCommand) {
  acquireLockStep(orderLockStep(transform({ input }, ({ input }) => ({ orderId: input.medusaOrderId }))));
  const plan = planDeliverStep(input);
  when("vynvori-fulfilment-not-delivered", { plan }, ({ plan }) => plan.kind === "run").then(() => {
    markOrderFulfillmentAsDeliveredWorkflow.runAsStep({ input: transform({ input, plan }, ({ input, plan }) => {
      if (plan.kind !== "run") throw new Error("Unexpected plan");
      return { orderId: input.medusaOrderId, fulfillmentId: plan.fulfillmentId };
    }) });
  });
  releaseLockStep(transform({ input }, ({ input }) => ({ key: input.medusaOrderId })));
  return new WorkflowResponse(plan);
});
