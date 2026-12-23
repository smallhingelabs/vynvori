/**
 * M5 S12 fulfilment command route (ADR-0031 S12 addendum): POST /vynvori/internal/fulfilment/command. VYNVORI's server asks Medusa to
 * read, release, ship or deliver the fulfilment of ONE production release. Server to server only, behind its own signature (domain, key
 * ring, audience, time window) over the exact body bytes. Every refusal before the signature passes is a bare 404, so the route looks
 * absent to anyone without a key; while any setting is unset it IS absent.
 *
 * Answers: 200 `ok` with the fulfilment (or null for a read that finds none), 409 `refused` with a code, 503 when the outcome is not
 * known. A caller never repeats a command blindly after 503: it reads first, and a repeated command is idempotent on the release id.
 */
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http";
import {
  FULFILMENT_COMMAND_PATH, FULFILMENT_SIGNATURE_HEADER, commandAudience, fulfilmentKeyRing, fulfilmentSkewSeconds, parseFulfilmentCommand, verifyFulfilment, type FulfilmentKeyRing,
} from "../../../../../workflows/vynvori/fulfilment-signature";
import { refusalCodeOf } from "../../../../../workflows/vynvori/fulfilment-rules";
import { deliverFulfilmentWorkflow, readFulfilment, releaseFulfilmentWorkflow, shipFulfilmentWorkflow } from "../../../../../workflows/vynvori/fulfilment-release";
import { PERSONALIZATION_SETTINGS_KEY } from "../../../../../workflows/vynvori/personalization-settings";

type Env = Readonly<Record<string, string | undefined>>;
type Settings = Readonly<{ audience: string; keyRing: FulfilmentKeyRing; skewSeconds: number }>;
/** Null unless every value is set and valid, on a local or staging Medusa. No default exists. */
export function fulfilmentCommandSettings(env: Env): Settings | null {
  if (env.M2_ENV !== "local" && env.M2_ENV !== "staging") return null;
  const keyRing = fulfilmentKeyRing(env, "command"), skewSeconds = fulfilmentSkewSeconds(env), projectId = env.M1B_MEDUSA_PROJECT_ID;
  let origin: URL;
  try { origin = new URL(env.M1B_MEDUSA_ORIGIN ?? ""); } catch { return null; }
  if (!keyRing || skewSeconds === undefined || origin.origin !== env.M1B_MEDUSA_ORIGIN || !projectId || projectId.length > 256 || /[\r\n]/.test(projectId)) return null;
  return Object.freeze({ audience: commandAudience(origin.origin, projectId), keyRing, skewSeconds });
}
let cached: { settings: Settings | null } | undefined;
/** Test seam only: forget the cached settings. */
export function resetFulfilmentCommandSettingsForTests() { cached = undefined; }

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.setHeader("Cache-Control", "no-store"); res.setHeader("Referrer-Policy", "no-referrer");
  const absent = () => res.status(404).json({ code: "NOT_FOUND" });
  cached ??= { settings: fulfilmentCommandSettings(process.env) };
  const config = cached.settings;
  if (!config || req.scope.hasRegistration(PERSONALIZATION_SETTINGS_KEY) !== true) return absent();
  if (req.originalUrl !== FULFILMENT_COMMAND_PATH || req.headers.origin !== undefined || req.headers.cookie !== undefined || !req.is("application/json")) return absent();
  const raw = (req as { rawBody?: unknown }).rawBody;
  if (!(raw instanceof Uint8Array) || !verifyFulfilment("command", config.audience, req.headers[FULFILMENT_SIGNATURE_HEADER], raw, config.keyRing, Date.now(), config.skewSeconds)) return absent();
  // Parsed again from the signed bytes: what is acted on is exactly what was signed.
  let command;
  try { command = parseFulfilmentCommand(JSON.parse(Buffer.from(raw).toString("utf8"))); } catch { command = null; }
  if (!command) return res.status(400).json({ code: "INVALID_COMMAND" });
  try {
    if (command.command === "release") await releaseFulfilmentWorkflow(req.scope).run({ input: command });
    else if (command.command === "ship") await shipFulfilmentWorkflow(req.scope).run({ input: command });
    else if (command.command === "deliver") await deliverFulfilmentWorkflow(req.scope).run({ input: command });
    const fulfilment = await readFulfilment(req.scope, command);
    if (command.command !== "read" && !fulfilment) return res.status(503).json({ code: "UNAVAILABLE" });
    return res.status(200).json({ kind: "ok", fulfilment });
  } catch (error) {
    const code = refusalCodeOf(error);
    return code ? res.status(409).json({ kind: "refused", code }) : res.status(503).json({ code: "UNAVAILABLE" });
  }
}
