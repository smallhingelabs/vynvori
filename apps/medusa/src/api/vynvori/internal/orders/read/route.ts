/**
 * M4 S9 service read route (ADR-0030 S9): POST /vynvori/internal/orders/read with body {"orderId": "order_..."}.
 * Server-to-server only, behind the service-read proof (its own domain, prefix, key ring and path). Every refusal before the
 * read is a bare 404, so the route is indistinguishable from an absent one to anyone without a valid service proof.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import { ContainerRegistrationKeys } from "@medusajs/framework/utils";
import { ORDER_READ_FIELDS, SERVICE_READ_PATH, orderReadResponse, serviceReadSettings, type ServiceReadSettings } from "../../../../../commerce/service-read";

let cached: { settings: ServiceReadSettings | null } | undefined;
function settings(): ServiceReadSettings | null {
  if (!cached) { try { cached = { settings: serviceReadSettings(process.env) }; } catch { cached = { settings: null }; } }
  return cached.settings;
}
/** Test seam only: forget the cached settings. */
export function resetServiceReadSettingsForTests() { cached = undefined; }

type Query = { graph(config: { entity: string; fields: string[]; filters: Record<string, unknown> }): Promise<{ data: unknown[] }> };

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store"); res.setHeader("Referrer-Policy", "no-referrer");
  const absent = () => res.status(404).json({ code: "NOT_FOUND" });
  const config = settings();
  if (!config) return absent();
  // Exact path, no query string; server-to-server only (no browser headers); JSON only.
  if (req.originalUrl !== SERVICE_READ_PATH || req.headers.origin !== undefined || req.headers.cookie !== undefined || !req.is("application/json")) return absent();
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.orderId !== "string" || !/^order_[A-Za-z0-9]{1,64}$/.test(body.orderId)) return absent();
  const proof = req.headers["x-vynvori-service"];
  if (typeof proof !== "string" || !config.proof.verify(proof, SERVICE_READ_PATH, { orderId: body.orderId })) return absent();
  let rows: unknown[];
  try {
    const query = req.scope.resolve<Query>(ContainerRegistrationKeys.QUERY);
    rows = (await query.graph({ entity: "order", fields: [...ORDER_READ_FIELDS], filters: { id: body.orderId } })).data;
  } catch { return res.status(503).json({ code: "UNAVAILABLE" }); }
  if (rows.length !== 1 || !rows[0] || typeof rows[0] !== "object") return res.status(200).json({ kind: "not_found" });
  try {
    return res.status(200).json({ kind: "found", ...orderReadResponse(rows[0] as Record<string, unknown>, new Date()) });
  } catch { return res.status(503).json({ code: "UNAVAILABLE" }); }
}
