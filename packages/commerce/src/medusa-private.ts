import "server-only";
import Medusa, { FetchError } from "@medusajs/js-sdk";
import { bridgeRequestProof, serviceReadProof, type BridgePayload } from "./medusa-proof-core";
import { MedusaOrderSnapshotV1Schema, MedusaPaymentStateV1Schema, type MedusaCommercePort, type MedusaFetchOutcome, type MedusaOrderSnapshotV1, type MedusaPaymentStateV1 } from "@vynvori/contracts/commerce-internal";
import { centralEntityId } from "./central-identity";
import { CommerceIdentityError, type NativeCustomerProvisioner, type ProvisioningResult } from "./commerce-identity";
import { CommerceStepError, CustomerAccessError, type CommerceStepErrorCode, type CommerceStepResult, type PrivateCustomerTransport, type CustomerMappingRef, type OwnedCustomerResult, type CustomerCredential } from "./customer-access";

export type PrivateMedusaConfig = Readonly<{ enabled: boolean; deployment: "local" | "staging"; origin: string; projectId: string; proofKeyId: string; proofKeys: Readonly<Record<string, Uint8Array>> }>;
export type PrivateServiceIdentity = (audience: string) => Promise<string>;
/** Fixed server-only SDK surface. No Admin API key, cookie jar, generic path or token persistence. */
export function privateMedusaClient(input: PrivateMedusaConfig, serviceIdentity: PrivateServiceIdentity): NativeCustomerProvisioner & PrivateCustomerTransport {
  const config = Object.freeze({ ...input });
  let sdk: Medusa | undefined, proof: ReturnType<typeof bridgeRequestProof> | undefined;
  if (config.enabled) {
    const url = new URL(config.origin);
    const local = config.deployment === "local" && url.protocol === "http:" && url.hostname === "127.0.0.1";
    const staging = config.deployment === "staging" && url.protocol === "https:" && url.hostname.endsWith(".run.app");
    if ((!local && !staging) || url.origin !== config.origin || !config.projectId || config.projectId.length > 256) throw new CommerceIdentityError("unavailable");
    proof = bridgeRequestProof({ origin: config.origin, projectId: config.projectId, keyId: config.proofKeyId, keys: config.proofKeys });
    const ignore = () => {};
    sdk = new Medusa({ baseUrl: config.origin, debug: false, auth: { type: "jwt", jwtTokenStorageMethod: "nostore", fetchCredentials: "omit" }, logger: { error: ignore, warn: ignore, info: ignore, debug: ignore } });
  }
  function mapping(value: CustomerMappingRef) {
    if (value.projectId !== config.projectId || ![value.authIdentityId, value.customerId].every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id))) throw new CustomerAccessError("not_found");
  }
  function customerFailure(error: unknown): CustomerAccessError {
    if (error instanceof CustomerAccessError) return error;
    if (error instanceof FetchError && error.status === 404) return new CustomerAccessError("not_found");
    if (error instanceof FetchError && error.status === 401) return new CustomerAccessError("reauth_required");
    return new CustomerAccessError("unavailable");
  }
  async function customerRpc(path: "/auth/customer/tcm/exchange" | "/auth/customer/tcm/owned", body: BridgePayload, accessToken: string, customerToken?: string): Promise<Record<string, unknown>> {
    if (!config.enabled || !sdk || !proof) throw new CustomerAccessError("disabled");
    try {
      const iam = await serviceIdentity(config.origin);
      if (!iam || iam.length > 16384 || /[\x00-\x20\x7f]/.test(iam)) throw new Error();
      const response = await sdk.client.fetch<Response>(path, { method: "POST", body, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { authorization: `Bearer ${accessToken}`, "x-serverless-authorization": `Bearer ${iam}`, "x-vynvori-bridge": proof.sign(path, body, accessToken), accept: "application/vnd.vynvori.bridge+json",
          ...(customerToken ? { "x-vynvori-customer-bearer": `Bearer ${customerToken}` } : {}) } });
      if (response.status !== 200 || !response.body) throw new Error();
      const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
      try { while (true) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > 32768) throw new Error(); chunks.push(part.value); } }
      finally { await reader.cancel(); reader.releaseLock(); }
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString()); if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      return value as Record<string, unknown>;
    } catch (error) { throw customerFailure(error); }
  }
  /** S6 refusal codes the website may see (ADR-0030 S6 `stepError`). BRIDGE_* and anything else are not passed through. */
  const STEP_CODES: Readonly<Record<string, CommerceStepErrorCode>> = Object.freeze({ NOT_FOUND: "NOT_FOUND", QUOTE_REJECTED: "QUOTE_REJECTED", LINE_CONFLICT: "LINE_CONFLICT",
    CART_NOT_OPEN: "CART_NOT_OPEN", CART_NOT_COMPLETABLE: "CART_NOT_COMPLETABLE", COMMERCE_STEP_REFUSED: "STEP_REFUSED", TENDER_UNAVAILABLE: "TENDER_UNAVAILABLE", TOTAL_CHANGED: "TOTAL_CHANGED", BRIDGE_REAUTH_REQUIRED: "REAUTH_REQUIRED" });
  const STEP_ID = /^[A-Za-z0-9_]{1,128}$/;
  const SHIPPING_OPTION_ID = /^so_[A-Za-z0-9]{1,64}$/;
  const SUMMARY_LINE_ID = /^cali_[A-Za-z0-9]{1,64}$/;
  const SUMMARY_QUOTE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  // Same set as the Medusa route's UNSAFE_TEXT: controls, zero-width and bidi-override characters never reach a page (S11b review LOW-2).
  const SHIPPING_NAME_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
  const CARD_CLIENT_SECRET = /^pi_[A-Za-z0-9]{1,128}_secret_[A-Za-z0-9]{1,128}$/;
  async function boundedJson(response: Response, limit: number): Promise<unknown> {
    if (!response.body) return null;
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
    try { while (true) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > limit) throw new Error(); chunks.push(part.value); } }
    finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { return null; }
  }
  const contactText = (value: unknown, max: number): value is string | null => value === null || (typeof value === "string" && value.length <= max && !/[\x00-\x1f\x7f]/.test(value));
  return Object.freeze({
    async exchange(value: Parameters<PrivateCustomerTransport["exchange"]>[0]): Promise<CustomerCredential> {
      try {
        mapping(value.mapping);
        const data = await customerRpc("/auth/customer/tcm/exchange", { authIdentityId: value.mapping.authIdentityId, customerId: value.mapping.customerId }, value.accessToken);
        if (data.projectId !== config.projectId || data.customerId !== value.mapping.customerId || data.authIdentityId !== value.mapping.authIdentityId || typeof data.token !== "string" || data.token.length > 8192 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(data.token)) throw new Error();
        // Consistency only. Medusa verifies the signature; its signing secret never enters the BFF.
        const header = JSON.parse(Buffer.from(data.token.split(".")[0]!, "base64url").toString()) as Record<string, unknown>;
        if (header.alg !== "HS256" || header.typ !== "JWT") throw new Error();
        const claims = JSON.parse(Buffer.from(data.token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>, metadata = claims.app_metadata as Record<string, unknown> | undefined;
        if (claims.actor_type !== "customer" || claims.actor_id !== value.mapping.customerId || claims.auth_identity_id !== value.mapping.authIdentityId || claims.auth_provider !== "tcm" || metadata?.customer_id !== value.mapping.customerId ||
            claims.iss !== config.origin || claims.aud !== "urn:vynvori:medusa:staging" || !Number.isSafeInteger(claims.exp) || (claims.exp as number) * 1000 !== data.expiresAt ||
            (data.expiresAt as number) <= Date.now() || (data.expiresAt as number) > value.identity.expiresAt) throw new Error();
        return Object.freeze({ token: data.token, expiresAt: data.expiresAt as number });
      } catch (error) { throw customerFailure(error); }
    },
    async owned(value: Parameters<PrivateCustomerTransport["owned"]>[0]): Promise<OwnedCustomerResult> {
      try {
        mapping(value.mapping);
        const data = await customerRpc("/auth/customer/tcm/owned", { authIdentityId: value.mapping.authIdentityId, customerId: value.mapping.customerId, action: value.request.action,
          ...(value.request.action === "read_cart" ? { resourceId: value.request.resourceId } : {}) }, value.accessToken, value.customerToken);
        if (value.request.action === "read_customer" && data.kind === "customer") {
          const row = data.customer as Record<string, unknown>;
          if (!row || row.id !== value.mapping.customerId || !contactText(row.email, 254) || !contactText(row.firstName, 200) || !contactText(row.lastName, 200)) throw new Error();
          return { kind: "customer", customer: { id: value.mapping.customerId, email: row.email, firstName: row.firstName, lastName: row.lastName } };
        }
        if (value.request.action === "read_cart" && data.kind === "cart") { const row = data.cart as Record<string, unknown>; if (!row || row.id !== value.request.resourceId) throw new Error(); return { kind: "cart", cart: { id: value.request.resourceId } }; }
        if (value.request.action === "read_orders" && data.kind === "orders" && Array.isArray(data.orders) && data.orders.length <= 50 && typeof data.hasMore === "boolean") {
          const orders = data.orders.map((row: Record<string, unknown>) => { if (!row || typeof row.id !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(row.id) || typeof row.status !== "string" || row.status.length > 64 || typeof row.createdAt !== "string" || row.createdAt.length > 32 || !Number.isFinite(Date.parse(row.createdAt))) throw new Error(); return { id: row.id, status: row.status, createdAt: row.createdAt }; });
          return { kind: "orders", orders, hasMore: data.hasMore };
        }
        throw new Error();
      } catch (error) { throw customerFailure(error); }
    },
    /**
     * M4 S6 step as this customer (ADR-0030 S7; founder grant 2026-12-06). Native fetch rather than the SDK, because the SDK drops the
     * S6 error code. Same headers as the M1b RPCs plus the brand's publishable key; no redirect, 10 s timeout, 32 KiB response cap.
     * A step that may have acted and whose answer is unreadable surfaces as UNAVAILABLE and is never retried here.
     */
    async commerceStep(value: Parameters<NonNullable<PrivateCustomerTransport["commerceStep"]>>[0]): Promise<CommerceStepResult> {
      if (!config.enabled || !proof) throw new CommerceStepError("UNAVAILABLE");
      try { mapping(value.mapping); } catch { throw new CommerceStepError("NOT_FOUND"); }
      const request = value.step;
      if (!/^pk_[A-Za-z0-9]{1,128}$/.test(request.publishableKey)) throw new CommerceStepError("UNAVAILABLE");
      if (request.step !== "create-cart" && !/^[A-Za-z0-9_-]{1,128}$/.test(request.cartId)) throw new CommerceStepError("NOT_FOUND");
      const path = request.step === "create-cart" ? "/store/vynvori/carts" : `/store/vynvori/carts/${request.cartId}/${request.step}`;
      const body: Record<string, string> = { ...request.input, authIdentityId: value.mapping.authIdentityId, customerId: value.mapping.customerId };
      if (Object.values(body).some(item => typeof item !== "string")) throw new CommerceStepError("UNAVAILABLE");
      let response: Response;
      try {
        const iam = await serviceIdentity(config.origin);
        if (!iam || iam.length > 16384 || /[\x00-\x20\x7f]/.test(iam)) throw new Error();
        response = await fetch(new URL(path, config.origin), { method: "POST", body: JSON.stringify(body), cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000),
          headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${value.accessToken}`, "x-serverless-authorization": `Bearer ${iam}`,
            "x-vynvori-bridge": proof.sign(path, body, value.accessToken), "x-vynvori-customer-bearer": `Bearer ${value.customerToken}`, "x-publishable-api-key": request.publishableKey } });
      } catch { throw new CommerceStepError("UNAVAILABLE"); }
      const data = await boundedJson(response, 32768).catch(() => null) as Record<string, unknown> | null;
      if (response.status !== 200) {
        const code = (data?.error as Record<string, unknown> | undefined)?.code;
        throw new CommerceStepError(typeof code === "string" && Object.hasOwn(STEP_CODES, code) ? STEP_CODES[code]! : response.status === 404 ? "NOT_FOUND" : "UNAVAILABLE");
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new CommerceStepError("UNAVAILABLE");
      const out: Record<string, unknown> = {};
      for (const key of ["cartId", "lineId", "paymentCollectionId", "orderId"] as const) {
        if (data[key] === undefined || (key === "orderId" && request.step === "order")) continue;
        if (typeof data[key] !== "string" || !STEP_ID.test(data[key] as string)) throw new CommerceStepError("UNAVAILABLE");
        out[key] = data[key] as string;
      }
      // Payments P5a (ADR-0029): the payment-session answer names its tender and, for card only, the intent's client secret.
      if (request.step === "payment-session") {
        if (data.tender !== request.input.tender) throw new CommerceStepError("UNAVAILABLE");
        out.tender = data.tender;
        const secret = data.cardClientSecret;
        if (request.input.tender === "card" ? typeof secret !== "string" || !CARD_CLIENT_SECRET.test(secret) : secret !== undefined) throw new CommerceStepError("UNAVAILABLE");
        if (secret !== undefined) out.cardClientSecret = secret;
      }
      if (request.step === "ctokens-balance") {
        const whole = (value: unknown, min: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= min;
        if (!whole(data.totalCtokens, 1) || !whole(data.balanceCtokens, 0) || !whole(data.afterCtokens, Number.MIN_SAFE_INTEGER) || typeof data.sufficient !== "boolean" ||
            typeof data.withinCaps !== "boolean" || data.afterCtokens !== (data.balanceCtokens as number) - (data.totalCtokens as number) ||
            data.sufficient !== (data.balanceCtokens as number) >= (data.totalCtokens as number)) throw new CommerceStepError("UNAVAILABLE");
        out.ctokens = Object.freeze({ totalCtokens: data.totalCtokens, balanceCtokens: data.balanceCtokens, afterCtokens: data.afterCtokens, sufficient: data.sufficient, withinCaps: data.withinCaps });
      }
      // M4 S11c: the order a cart became. The answer must name this cart, and the order id is a well-formed id or an explicit null.
      if (request.step === "order") {
        const orderId = data.orderId;
        if (data.cartId !== request.cartId || !(orderId === null || (typeof orderId === "string" && /^order_[A-Za-z0-9]{1,64}$/.test(orderId)))) throw new CommerceStepError("UNAVAILABLE");
        out.cartOrder = Object.freeze({ orderId: orderId as string | null });
      }
      // M4 S11b (ADR-0030 D15): the delivery options of the owner's cart. Every field is re-checked here; one bad option fails the
      // whole answer (UNAVAILABLE), so the website never shows a partial or reshaped list.
      if (request.step === "shipping-options") {
        const currencyCode = data.currencyCode, list = data.shippingOptions;
        if (data.cartId !== request.cartId || typeof currencyCode !== "string" || !/^[a-z]{3}$/.test(currencyCode) || !Array.isArray(list) || list.length > 20) throw new CommerceStepError("UNAVAILABLE");
        const seen = new Set<string>();
        const options = list.map(item => {
          const row = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : null;
          if (!row || Object.keys(row).sort().join() !== "amountMinor,id,insufficientInventory,name" || typeof row.id !== "string" || !SHIPPING_OPTION_ID.test(row.id) || seen.has(row.id)
              || typeof row.name !== "string" || row.name.length < 1 || row.name.length > 200 || row.name.trim() !== row.name || SHIPPING_NAME_UNSAFE.test(row.name)
              || typeof row.amountMinor !== "number" || !Number.isSafeInteger(row.amountMinor) || row.amountMinor < 0 || typeof row.insufficientInventory !== "boolean") throw new CommerceStepError("UNAVAILABLE");
          seen.add(row.id);
          return Object.freeze({ id: row.id, name: row.name, amountMinor: row.amountMinor, insufficientInventory: row.insufficientInventory });
        });
        out.shipping = Object.freeze({ currencyCode, options: Object.freeze(options) });
      }
      // M4 S11b-2: the cart's totals. Exact keys, whole non-negative minor amounts that add up, and well-formed line and quote ids;
      // anything else fails the whole answer (UNAVAILABLE), so the website never shows or confirms a figure Medusa did not give.
      if (request.step === "summary") {
        const expected = "cartId,currencyCode,itemTotalMinor,lines,shippingTotalMinor,taxTotalMinor,totalMinor";
        const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
        const { currencyCode, itemTotalMinor, shippingTotalMinor, taxTotalMinor, totalMinor, lines } = data;
        if (Object.keys(data).sort().join() !== expected || data.cartId !== request.cartId || typeof currencyCode !== "string" || !/^[a-z]{3}$/.test(currencyCode)
            || !whole(itemTotalMinor) || !whole(shippingTotalMinor) || !whole(taxTotalMinor) || !whole(totalMinor) || !Array.isArray(lines) || lines.length > 50) throw new CommerceStepError("UNAVAILABLE");
        const seen = new Set<string>(), quotes = new Set<string>();
        const parsed = lines.map(item => {
          const row = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : null;
          if (!row || Object.keys(row).sort().join() !== "lineId,quoteId" || typeof row.lineId !== "string" || !SUMMARY_LINE_ID.test(row.lineId) || seen.has(row.lineId)
              || !(row.quoteId === null || (typeof row.quoteId === "string" && SUMMARY_QUOTE_ID.test(row.quoteId) && !quotes.has(row.quoteId)))) throw new CommerceStepError("UNAVAILABLE");
          seen.add(row.lineId); if (row.quoteId !== null) quotes.add(row.quoteId as string);
          return Object.freeze({ lineId: row.lineId, quoteId: row.quoteId as string | null });
        });
        out.summary = Object.freeze({ currencyCode, itemTotalMinor, shippingTotalMinor, taxTotalMinor, totalMinor, lines: Object.freeze(parsed) });
      }
      return Object.freeze(out) as CommerceStepResult;
    },
    async ensure(value: Parameters<NativeCustomerProvisioner["ensure"]>[0]): Promise<ProvisioningResult> {
      if (!config.enabled || !sdk || !proof) throw new CommerceIdentityError("disabled");
      if (value.projectId !== config.projectId || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.operationId) || !["create", "reconcile"].includes(value.mode)) throw new CommerceIdentityError("conflict");
      const path = "/auth/customer/tcm/provision", body = { mode: value.mode, operationId: value.operationId, originalEmail: value.originalEmail };
      let dispatched = false;
      try {
        const iam = await serviceIdentity(config.origin);
        if (!iam || iam.length > 16384 || /[\x00-\x20\x7f]/.test(iam)) throw new Error();
        const headers = { authorization: `Bearer ${value.accessToken}`, "x-serverless-authorization": `Bearer ${iam}`, "x-vynvori-bridge": proof.sign(path, body, value.accessToken), accept: "application/vnd.vynvori.bridge+json" };
        dispatched = true;
        const response = await sdk.client.fetch<Response>(path, { method: "POST", body, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000), headers });
        if (![200, 202].includes(response.status) || !response.body) throw new Error();
        const reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
        try {
          while (true) { const part = await reader.read(); if (part.done) break; bytes += part.value.length; if (bytes > 16384) throw new Error(); chunks.push(part.value); }
        } finally { await reader.cancel(); reader.releaseLock(); }
        const result: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!result || typeof result !== "object") throw new Error();
        const data = result as Record<string, unknown>, entityId = centralEntityId(value.identity.issuer, value.identity.subject);
        if (data.operationId !== value.operationId || data.projectId !== config.projectId || data.entityId !== entityId) throw new CommerceIdentityError("conflict");
        if (data.state === "reconcile_required") return { state: "reconcile_required", projectId: config.projectId, entityId, operationId: value.operationId };
        if (data.state !== "ready" || ![data.authIdentityId, data.customerId].every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id))) throw new Error();
        return { state: "ready", projectId: config.projectId, operationId: value.operationId, entityId, authIdentityId: data.authIdentityId as string, customerId: data.customerId as string };
      } catch (error) {
        if (!dispatched) throw new CommerceIdentityError("not_started");
        if (error instanceof CommerceIdentityError) throw error;
        if (error instanceof FetchError && error.status === 409) throw new CommerceIdentityError("conflict");
        throw new CommerceIdentityError("unavailable");
      }
    },
  });
}

// ---- M4 S9 service read (ADR-0030 S9; Root decision 2026-12-06; NEW trust path for the founder's review) ----------------------

export type ServiceMedusaConfig = Readonly<{ deployment: "local" | "staging"; origin: string; projectId: string; proofKeyId: string; proofKeys: Readonly<Record<string, Uint8Array>>; pageSize: number | null; salesChannelId: string }>;
export type ChangedOrdersPage = Readonly<{ orders: readonly Readonly<{ orderId: string; updatedAt: string }>[]; hasMore: boolean }>;
export type ServiceMedusaClient = MedusaCommercePort & Readonly<{ changedOrders(after: Readonly<{ updatedAt: string; orderId: string }> | null, signal: AbortSignal): Promise<MedusaFetchOutcome<ChangedOrdersPage>> }>;
const SERVICE_ORDER_ID = /^order_[A-Za-z0-9]{1,64}$/;
const SERVICE_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Technical bound only; the configured page size (M4_RECONCILE_PAGE_SIZE) must fit under the Medusa route's own bound. */
const SERVICE_MAX_PAGE = 500;

/**
 * Server-to-server Medusa reads for the S9 receiver and reconciler ONLY. The service key ring is separate from the user-bridge
 * keys and is constructed only in those two runtimes. Every outcome is `found`, `not_found` or `unavailable`; a transport error,
 * a timeout, a non-200 or a response that does not parse is `unavailable`, never "no order" or "not paid". No retry here.
 */
export function serviceMedusaClient(input: ServiceMedusaConfig, serviceIdentity: PrivateServiceIdentity, transport: typeof fetch = fetch): ServiceMedusaClient {
  const config = Object.freeze({ ...input });
  const url = new URL(config.origin);
  const local = config.deployment === "local" && url.protocol === "http:" && url.hostname === "127.0.0.1";
  const staging = config.deployment === "staging" && url.protocol === "https:" && url.hostname.endsWith(".run.app");
  if ((!local && !staging) || url.origin !== config.origin || !config.projectId || config.projectId.length > 256
    || typeof config.salesChannelId !== "string" || !/^sc_[A-Za-z0-9]{1,64}$/.test(config.salesChannelId)
    || (config.pageSize !== null && (!Number.isSafeInteger(config.pageSize) || config.pageSize < 1 || config.pageSize > SERVICE_MAX_PAGE))) throw new CommerceIdentityError("unavailable");
  const proof = serviceReadProof({ origin: config.origin, projectId: config.projectId, keyId: config.proofKeyId, keys: config.proofKeys });
  async function call(path: "/vynvori/internal/orders/read" | "/vynvori/internal/orders/changed", body: Record<string, string>, signal: AbortSignal): Promise<{ kind: "ok"; data: Record<string, unknown> } | { kind: "unavailable"; reason: "timeout" | "transport" | "invalid_response" }> {
    let response: Response;
    try {
      const iam = await serviceIdentity(config.origin);
      if (!iam || iam.length > 16384 || /[\x00-\x20\x7f]/.test(iam)) throw new Error();
      response = await transport(new URL(path, config.origin), { method: "POST", body: JSON.stringify(body), cache: "no-store", redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        headers: { "content-type": "application/json", accept: "application/json", "x-serverless-authorization": `Bearer ${iam}`, "x-vynvori-service": proof.sign(path, body) } });
    } catch (error) { return { kind: "unavailable", reason: error instanceof DOMException && error.name === "TimeoutError" ? "timeout" : "transport" }; }
    if (response.status !== 200) { await response.body?.cancel().catch(() => {}); return { kind: "unavailable", reason: "transport" }; }
    const reader = response.body?.getReader();
    if (!reader) return { kind: "unavailable", reason: "invalid_response" };
    const chunks: Uint8Array[] = []; let size = 0;
    try { while (true) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > 262144) return { kind: "unavailable", reason: "invalid_response" }; chunks.push(part.value); } }
    catch { return { kind: "unavailable", reason: "transport" }; }
    finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    try {
      const data: unknown = JSON.parse(Buffer.concat(chunks).toString());
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
      return { kind: "ok", data: data as Record<string, unknown> };
    } catch { return { kind: "unavailable", reason: "invalid_response" }; }
  }
  async function read(orderId: string, signal: AbortSignal): Promise<MedusaFetchOutcome<{ order: unknown; payment: unknown }>> {
    if (!SERVICE_ORDER_ID.test(orderId)) return { kind: "not_found" };
    const result = await call("/vynvori/internal/orders/read", { orderId }, signal);
    if (result.kind === "unavailable") return result;
    if (result.data.kind === "not_found") return { kind: "not_found" };
    if (result.data.kind !== "found") return { kind: "unavailable", reason: "invalid_response" };
    return { kind: "found", value: { order: result.data.order, payment: result.data.payment } };
  }
  return Object.freeze({
    /** Contract validation happens in ingest (`MedusaOrderSnapshotV1Schema`); here only the id is pinned to the request. */
    async fetchOrder(orderId: string, signal: AbortSignal): Promise<MedusaFetchOutcome<MedusaOrderSnapshotV1>> {
      const outcome = await read(orderId, signal);
      if (outcome.kind !== "found") return outcome;
      const parsed = MedusaOrderSnapshotV1Schema.safeParse(outcome.value.order);
      return parsed.success && parsed.data.medusaOrderId === orderId ? { kind: "found", value: parsed.data } : { kind: "unavailable", reason: "invalid_response" };
    },
    async fetchPaymentState(orderId: string, signal: AbortSignal): Promise<MedusaFetchOutcome<MedusaPaymentStateV1>> {
      const outcome = await read(orderId, signal);
      if (outcome.kind !== "found") return outcome;
      const parsed = MedusaPaymentStateV1Schema.safeParse(outcome.value.payment);
      return parsed.success && parsed.data.medusaOrderId === orderId ? { kind: "found", value: parsed.data } : { kind: "unavailable", reason: "invalid_response" };
    },
    async changedOrders(after: Readonly<{ updatedAt: string; orderId: string }> | null, signal: AbortSignal): Promise<MedusaFetchOutcome<ChangedOrdersPage>> {
      // The receiver runtime has no page size (it never lists); only the reconciler's runtime sets one.
      const pageSize = config.pageSize;
      if (pageSize === null) return { kind: "unavailable", reason: "transport" };
      if (after !== null && (!SERVICE_ISO.test(after.updatedAt) || !SERVICE_ORDER_ID.test(after.orderId))) return { kind: "unavailable", reason: "invalid_response" };
      const result = await call("/vynvori/internal/orders/changed", { afterUpdatedAt: after?.updatedAt ?? "", afterId: after?.orderId ?? "", limit: String(pageSize), salesChannelId: config.salesChannelId }, signal);
      if (result.kind === "unavailable") return result;
      const { orders, hasMore } = result.data;
      if (!Array.isArray(orders) || orders.length > pageSize || typeof hasMore !== "boolean") return { kind: "unavailable", reason: "invalid_response" };
      const page: { orderId: string; updatedAt: string }[] = [];
      for (const row of orders as unknown[]) {
        const record = row as Record<string, unknown> | null;
        if (!record || typeof record.orderId !== "string" || !SERVICE_ORDER_ID.test(record.orderId) || typeof record.updatedAt !== "string" || !SERVICE_ISO.test(record.updatedAt)) return { kind: "unavailable", reason: "invalid_response" };
        page.push({ orderId: record.orderId, updatedAt: record.updatedAt });
      }
      return { kind: "found", value: Object.freeze({ orders: Object.freeze(page), hasMore }) };
    },
  });
}
