// Responses of the M6a mock Studio routes (ADR-0026 D3 and D6; step SM3a).
//
// Every response is JSON, `no-store`, `noindex`, and varies on Cookie. A closed switch, an absent project, another owner's project, another
// brand's project and a request with no session all give the SAME 404 (status, body and headers), so nobody can tell them apart. An engine
// rejection maps to an HTTP status in the spirit of doc 16 (409 stale or conflict, 402 insufficient balance, 422 invalid plan or rights, 503
// capability unavailable) and to a fixed message chosen here by code, never the engine's text, so no brief text, key or id can reach an
// error. `customerCode` is the public CustomerErrorCode when one exists. Nothing here logs.
import { CustomerErrorCodeSchema, type CustomerErrorCode } from "@vynvori/contracts";
import type { EngineFailureCode, StudioResult } from "../engine/store";
import type { StudioGuardError } from "./guard";

function headers(setCookies: readonly string[] = []): Headers {
  const out = new Headers({
    "cache-control": "private, no-store, max-age=0", pragma: "no-cache", vary: "Cookie", "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff", "x-robots-tag": "noindex, nofollow",
  });
  for (const value of setCookies) out.append("set-cookie", value);
  return out;
}

export function jsonResponse(value: unknown, status = 200, setCookies: readonly string[] = []): Response {
  return Response.json(value, { status, headers: headers(setCookies) });
}

const NOT_FOUND_BODY = Object.freeze({ error: Object.freeze({ code: "NOT_FOUND", customerCode: null, message: "Not found." }) });
/** The one 404 of the mock: closed, absent, foreign and sessionless are identical. Never sets a cookie. */
export const notFound = (): Response => jsonResponse(NOT_FOUND_BODY, 404);

export const unavailable = (): Response => jsonResponse({ error: { code: "STUDIO_MOCK_UNAVAILABLE", customerCode: null, message: "The Studio simulation is temporarily unavailable." } }, 503);

const GUARD_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  INVALID_REQUEST: "The request is not valid.", FORBIDDEN: "This request is not permitted.", PAYLOAD_TOO_LARGE: "The request is too large.",
  UNSUPPORTED_MEDIA_TYPE: "The request must be JSON.",
});
export const guardFailure = (error: StudioGuardError): Response =>
  jsonResponse({ error: { code: error.code, customerCode: null, message: GUARD_MESSAGES[error.code] ?? GUARD_MESSAGES.INVALID_REQUEST } }, error.status);

/** HTTP status per engine failure. Codes SM2b may add fall back to 409; NOT_FOUND never reaches this table (it is the uniform 404). */
const ENGINE_STATUS: Readonly<Partial<Record<EngineFailureCode, number>>> = Object.freeze({
  INVALID_COMMAND: 400, AUTH_REQUIRED: 401, INSUFFICIENT_CREDITS: 402, RIGHTS_ACK_REQUIRED: 422, RIGHTS_INELIGIBLE: 422,
  DIRECTOR_UNAVAILABLE: 503, CONCEPT_MODEL_UNQUALIFIED: 503, STANDARD_FINAL_UNQUALIFIED: 503, DOWNSTREAM_USE_UNAVAILABLE: 503,
  IDEMPOTENCY_CONFLICT: 409, STALE_REVISION: 409, WRONG_STAGE: 409, PROMO_UNAVAILABLE: 409, PLAN_NOT_APPROVED: 409, PLAN_STALE: 409,
  QUOTE_STALE: 409, QUOTE_EXPIRED: 409, PROMO_ALREADY_USED: 409, CLAIM_CONFLICT: 409,
});

/** Fixed customer-safe wording per code. The screen in the body carries the detail the UI shows. */
const ENGINE_MESSAGES: Readonly<Partial<Record<EngineFailureCode, string>>> = Object.freeze({
  INVALID_COMMAND: "The request is not valid.",
  IDEMPOTENCY_CONFLICT: "That Idempotency-Key was already used for a different request.",
  STALE_REVISION: "The project changed. Here is the current state.",
  WRONG_STAGE: "That action is not available at this step.",
  RIGHTS_ACK_REQUIRED: "Confirm that you have the right to use your material first.",
  DIRECTOR_UNAVAILABLE: "Planning is unavailable right now. Your brief is saved.",
  PROMO_UNAVAILABLE: "The free preview is not available for this project.",
  AUTH_REQUIRED: "Sign in (simulation) to continue. Nothing was held.",
  PLAN_NOT_APPROVED: "Approve a plan first.",
  PLAN_STALE: "The plan or brief changed after you read it.",
  QUOTE_STALE: "The quote changed. Review the current quote.",
  QUOTE_EXPIRED: "The quote is no longer valid. Review a new quote.",
  INSUFFICIENT_CREDITS: "There are not enough sample credits for this quote. Nothing was held.",
  CONCEPT_MODEL_UNQUALIFIED: "Concepts are unavailable right now. Your plan is kept.",
  STANDARD_FINAL_UNQUALIFIED: "A Standard final is not available, so the package cannot be offered.",
  DOWNSTREAM_USE_UNAVAILABLE: "No eligible use is available, so the package cannot be offered.",
  RIGHTS_INELIGIBLE: "This cannot be offered with the current rights.",
  PROMO_ALREADY_USED: "The free preview was already used.",
  CLAIM_CONFLICT: "Another request is using this claim. Review the current state.",
});

const customerCodeOf = (code: string): CustomerErrorCode | null => {
  const parsed = CustomerErrorCodeSchema.safeParse(code);
  return parsed.success ? parsed.data : null;
};

/**
 * One engine result as HTTP. Success: `{ projectId, revision, replayed, screen }` with `successStatus` on a fresh result and 200 on a replay.
 * Failure: the error, plus the current revision and screen when the engine returned one, so the client can re-sync after a stale revision.
 */
export function engineResponse(result: StudioResult, successStatus = 200, setCookies: readonly string[] = []): Response {
  if (result.ok) {
    return jsonResponse({ projectId: result.projectId, revision: result.revision, replayed: result.replayed, screen: result.screen }, result.replayed ? 200 : successStatus, setCookies);
  }
  if (result.code === "NOT_FOUND") return notFound();
  const body = {
    error: { code: result.code, customerCode: customerCodeOf(result.code), message: ENGINE_MESSAGES[result.code] ?? "That action is not available at this step." },
    projectId: result.projectId, revision: result.revision, replayed: result.replayed, screen: result.screen,
  };
  return jsonResponse(body, ENGINE_STATUS[result.code] ?? 409, setCookies);
}
