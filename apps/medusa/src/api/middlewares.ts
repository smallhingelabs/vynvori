import { defineMiddlewares, validateAndTransformBody, type MedusaRequest, type MedusaResponse, type MedusaNextFunction } from "@medusajs/framework/http";
import { ProvisionSchema, ExchangeSchema, OwnedSchema } from "../auth/provision-schema";
import { carriesKey, carriesReleaseMarker } from "../workflows/vynvori/commerce-guards";
import { DISPUTE_MARKER_KEY } from "../payments/reconcile";
import { PERSONALIZATION_SETTINGS_KEY } from "../workflows/vynvori/personalization-settings";
import { isBridgePath } from "../auth/medusa-proof";
/** Store read routes that leak other channels' products on 2.23.1 (ADR-0030 fact 15, issue #18112). No VYNVORI page uses them (D6). */
export const CROSS_CHANNEL_LEAK_ROUTES = ["/store/collections", "/store/product-categories", "/store/product-tags", "/store/product-types"] as const;
export function foundationBoundary(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  // CORS is not authorization. Explicitly block provisioning and ALL Store writes.
  // Express global mounts can trim req.path; retain the original path and match case-insensitively.
  // Only origin-form request targets ("/path"). An absolute-form target ("http://host/store/...") or a "//host" target would
  // otherwise skip every prefix check below while Express still routes it (S6 security review, HIGH-1).
  if (typeof req.originalUrl !== "string" || !req.originalUrl.startsWith("/") || req.originalUrl.startsWith("//") || req.originalUrl.includes("\\")) {
    res.status(400).json({ code: "INVALID_PATH" }); return;
  }
  let path: string;
  try { path = decodeURIComponent(req.originalUrl.split("?")[0] ?? "").toLowerCase(); }
  catch { res.status(400).json({ code: "INVALID_PATH" }); return; }
  const enrolled = req.scope?.hasRegistration("vynvoriTcmBridge") === true;
  const privateProvision = req.method === "POST" && ["/auth/customer/tcm/provision", "/auth/customer/tcm/exchange", "/auth/customer/tcm/owned"].includes(req.originalUrl) && enrolled;
  // M4 S6 (ADR-0030; founder grant 2026-12-06): the ONLY Store writes that pass are the bridge-proofed personalized-checkout
  // steps, and only while the private bridge is enrolled and the sandbox settings are registered. Every stock Store write stays 403.
  const personalization = req.scope?.hasRegistration(PERSONALIZATION_SETTINGS_KEY) === true;
  const commerceStep = req.method === "POST" && enrolled && personalization && path.startsWith("/store/vynvori/") && isBridgePath(path);
  const stockCustomer = ["/store/customers", "/store/orders", "/store/carts"].some(prefix => path.startsWith(prefix));
  if (CROSS_CHANNEL_LEAK_ROUTES.some(prefix => path === prefix || path.startsWith(`${prefix}/`))) {
    res.status(403).json({ code: "M2_OPERATION_DISABLED" }); return;
  }
  if (stockCustomer && ["GET", "HEAD"].includes(req.method)) {
    // Preserve M2's unauthorized response while keeping cached customer/admin tokens outside the private bridge.
    res.status(401).json({ code: "UNAUTHORIZED" }); return;
  }
  if ((path.startsWith("/auth/customer") && !privateProvision) ||
      stockCustomer ||
      (path.startsWith("/store") && !["GET", "HEAD", "OPTIONS"].includes(req.method) && !commerceStep)) {
    res.status(403).json({ code: "M2_OPERATION_DISABLED" });
    return;
  }
  next();
}
/**
 * Plan D12: the fulfilment release marker has one writer, M5 S12, and it writes through the order module, never through the
 * Admin HTTP API. So any Admin write whose body names the marker key, at any depth, is refused before a route runs.
 */
export function releaseMarkerWriteGuard(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && carriesReleaseMarker(req.body)) {
    res.status(403).json({ code: "RELEASE_MARKER_READ_ONLY" }); return;
  }
  // ADR-0029 D10 (P6 review LOW 7, defence in depth): the card-payment dispute marker is written only by the P6 reconciliation
  // pass through the payment module. An Admin write that names it is refused before a route runs.
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && carriesKey(req.body, DISPUTE_MARKER_KEY)) {
    res.status(403).json({ code: "DISPUTE_MARKER_READ_ONLY" }); return;
  }
  next();
}
export default defineMiddlewares({ routes: [{ matcher: "/*", middlewares: [foundationBoundary] },
  { matcher: "/admin/*", middlewares: [releaseMarkerWriteGuard] },
  { matcher: "/store/vynvori/*", method: "POST", bodyParser: { sizeLimit: "160kb" }, middlewares: [] },
  // M5 S12: the fulfilment command is signed over its exact bytes, so the route needs the raw body.
  { matcher: "/vynvori/internal/fulfilment/command", method: "POST", bodyParser: { sizeLimit: "4kb", preserveRawBody: true }, middlewares: [] },
  { matcher: "/auth/customer/tcm/provision", method: "POST", bodyParser: { sizeLimit: "2kb" }, middlewares: [validateAndTransformBody(ProvisionSchema)] },
  { matcher: "/auth/customer/tcm/exchange", method: "POST", bodyParser: { sizeLimit: "2kb" }, middlewares: [validateAndTransformBody(ExchangeSchema)] },
  { matcher: "/auth/customer/tcm/owned", method: "POST", bodyParser: { sizeLimit: "2kb" }, middlewares: [validateAndTransformBody(OwnedSchema)] }] });
