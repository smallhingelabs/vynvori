/**
 * M4 S9 (ADR-0030 D8): one subscriber for the five hint events (coordinator decision 2026-12-06 under the founder's delegated
 * go): `order.placed` and `payment.capture.created` (a payment captured inside authorize emits no `payment.captured`, fact in
 * the D8 note), `payment.captured`, `payment.refund.created` and `order.canceled` (the last two are parked by the BFF until S10).
 * It posts an id-only signed hint, best effort, and never throws. Publishing is off unless both event settings are present.
 */
import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { HINT_EVENT_NAMES } from "../commerce/commerce-event-signature";
import { hintPublisherSettings, publishHint, type HintPublisherSettings } from "../commerce/hint-publisher";

let cached: { settings: HintPublisherSettings | null } | { error: true } | undefined;
function settings(): HintPublisherSettings | null {
  if (!cached) { try { cached = { settings: hintPublisherSettings(process.env) }; } catch { cached = { error: true }; } }
  if ("error" in cached) throw new Error("Invalid event hint configuration");
  return cached.settings;
}
/** Test seam only: forget the cached settings. */
export function resetHintSettingsForTests() { cached = undefined; }

type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown> }): Promise<{ data: unknown[] }> };
type Logger = { info(message: string): void; warn(message: string): void };

export default async function vynvoriCommerceHints({ event, container }: SubscriberArgs<{ id: string }>): Promise<void> {
  let logger: Logger | null = null;
  try { logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER); } catch { /* logging is best effort */ }
  await publishHint({
    settings,
    graph: config => container.resolve<Query>(ContainerRegistrationKeys.QUERY).graph(config),
    fetch: globalThis.fetch,
    now: Date.now,
    // Kind and status only: never an id, a body or a key.
    log: (outcome, name, status) => {
      if (outcome === "off") return;
      const line = `vynvori commerce hint ${name}: ${outcome}${status === undefined ? "" : ` (${status})`}`;
      if (outcome === "posted") logger?.info(line); else logger?.warn(line);
    },
  }, event.name, event.data);
}

export const config: SubscriberConfig = { event: [...HINT_EVENT_NAMES], context: { subscriberId: "vynvori-commerce-hints" } };
