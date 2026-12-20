/**
 * M5 S10: the customer order screen's model. Pure and framework-free, so a unit test and the fixture browser run use it as it is. It turns what the S10 order routes
 * answer (`/api/v1/orders/:id/status` and the proof and approval routes) into one screen state, and nothing else. It decides no production state, no label and no
 * approval: the twelve labels are the server's projection (doc 11, ADR-0031 D14), checked here against the contract list and never repaired. It makes no promise
 * about time, money or an outcome: no ETA exists in any answer, so none is shown. The words a customer reads about quality checking are the fixed copy below, the
 * same for every brand (a test pins that no brand name or token reaches this file).
 */
import { PRODUCTION_STATUS_LABELS, type ProductionStatusLabel } from "@vynvori/contracts/production-public";

export type { ProductionStatusLabel };
export type LineView = Readonly<{ lineId: string; label: ProductionStatusLabel; proofApprovalPending: boolean; updatedAt: string }>;
export type OrderView = Readonly<{ orderId: string; lines: readonly LineView[] }>;

export type ProblemKind =
  | "closed" | "sign_in" | "not_found" | "not_configured" | "unavailable" | "rate_limited" | "invalid"
  | "stale_proof" | "proof_unavailable" | "approve_unconfirmed" | "needs_secure_context";
export type Problem = Readonly<{ kind: ProblemKind; retryable: boolean }>;

export type ScreenState<T> =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "ready"; data: T }>
  | Readonly<{ status: "problem"; problem: Problem }>;

/** What each problem says. Fixed words: the server's own message is never echoed, so no server detail can reach the page. */
export const PROBLEM_TEXT: Readonly<Record<ProblemKind, Readonly<{ title: string; body: string }>>> = Object.freeze({
  closed: { title: "Order status is not available", body: "This part of your account is not open here yet. Nothing was lost, and your order is not affected." },
  sign_in: { title: "Sign in to see your order", body: "Your orders are private to your account. Sign in, then come back to this page." },
  not_found: { title: "We could not find that order", body: "It may not exist, or it may belong to another account." },
  not_configured: { title: "Proof viewing is not set up yet", body: "We cannot show proofs here yet. Nothing was lost, and nothing is printed without your approval." },
  unavailable: { title: "Order status is temporarily unavailable", body: "We could not load this just now. Nothing was changed. Try again in a moment." },
  rate_limited: { title: "Too many requests", body: "Wait a moment, then try again." },
  invalid: { title: "That could not be sent", body: "Reload the page and try again." },
  stale_proof: { title: "This proof is out of date", body: "A newer proof exists, so your approval was not recorded. Reload the page to see the current one." },
  proof_unavailable: { title: "We could not show the proof", body: "Nothing was approved. Try again in a moment." },
  approve_unconfirmed: { title: "We could not confirm your approval", body: "It may not have been recorded. Approve again: it will not be counted twice." },
  needs_secure_context: { title: "This page needs a secure connection", body: "Open it over https to see and approve a proof." },
});

/** The fixed words each label gets under it. They say what the label means and, for the two waiting labels, who is waiting on whom. Never a time or an amount. */
export const LABEL_NOTE: Readonly<Record<ProductionStatusLabel, string>> = Object.freeze({
  "Checking artwork": "We are checking your artwork files.",
  "Preparing proof": "We are preparing a proof of how your design will print.",
  "Awaiting human quality approval": "A person on our team has to check your proof before anything is printed.",
  "Awaiting customer proof approval": "A new proof is ready. Nothing moves on until you look at it and approve it.",
  "Approved for production": "A person on our team approved your proof.",
  "Sent to print partner": "Your order was handed to our print partner.",
  "Printing": "Your order is being printed.",
  "Packed": "Your order is packed.",
  "Awaiting dispatch": "Your order is waiting for the carrier.",
  "Shipped": "Your order is with the carrier.",
  "Delivered": "The carrier reports your order as delivered.",
  "Support review": "A person on our team is looking at this line. Open a support case if you have a question.",
});

/** The quality-check disclosure. The same words for every brand and every state: a brand look changes colour and type, never this copy. */
export const QA_DISCLOSURE = Object.freeze({
  title: "How your order is checked",
  points: Object.freeze([
    "Paying for an order is not permission to print it. A person on our team checks every custom proof before anything is printed.",
    "If your design changes after a proof, you get a new proof and nothing moves on until you approve it.",
    "Your approval of a proof is not the quality check. After you approve, a person still checks it.",
    "Colours on a screen can differ from the printed garment.",
  ]),
});

export const ORDER_ID = /^[A-Za-z0-9_]{1,128}$/;
export const isOrderId = (value: string) => ORDER_ID.test(value);
const LINE_ID = ORDER_ID;
const LABELS = new Set<string>(PRODUCTION_STATUS_LABELS);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads one order as the route answers it. Only the four customer fields of a line are kept; a wrong type or an unknown label makes the whole answer unreadable. */
export function readOrder(body: unknown): OrderView | null {
  if (!isRecord(body) || body.schemaVersion !== "production-order-status.v1" || typeof body.medusaOrderId !== "string" || !ORDER_ID.test(body.medusaOrderId)) return null;
  if (!Array.isArray(body.lines) || body.lines.length === 0) return null;
  const lines: LineView[] = [];
  for (const entry of body.lines as unknown[]) {
    if (!isRecord(entry)) return null;
    const { medusaLineItemId, label, proofApprovalPending, updatedAt } = entry;
    if (typeof medusaLineItemId !== "string" || !LINE_ID.test(medusaLineItemId) || typeof label !== "string" || !LABELS.has(label)) return null;
    if (typeof proofApprovalPending !== "boolean" || typeof updatedAt !== "string" || updatedAt.length === 0 || updatedAt.length > 64) return null;
    lines.push(Object.freeze({ lineId: medusaLineItemId, label: label as ProductionStatusLabel, proofApprovalPending, updatedAt }));
  }
  return Object.freeze({ orderId: body.medusaOrderId, lines: Object.freeze(lines) });
}

/** A line can show a proof only while the server says approval is pending AND the label agrees; a disagreement is read as no proof, never as a proof to approve. */
export const owesApproval = (line: LineView) => line.proofApprovalPending && line.label === "Awaiting customer proof approval";

const errorCode = (body: unknown): string | null => {
  if (!isRecord(body) || !isRecord(body.error)) return null;
  return typeof body.error.code === "string" ? body.error.code : null;
};

/** Maps a failed answer to a fixed problem. A null answer is "could not reach"; anything not understood is "unavailable", never a guess. */
export function problemFor(status: number, body: unknown): Problem {
  const code = errorCode(body);
  if (status === 401 || code === "ORDER_AUTH_REQUIRED") return { kind: "sign_in", retryable: false };
  if (status === 404 || code === "ORDER_NOT_FOUND") return { kind: "not_found", retryable: false };
  if (code === "ORDER_DISABLED") return { kind: "closed", retryable: false };
  if (code === "ORDER_NOT_CONFIGURED") return { kind: "not_configured", retryable: false };
  if (code === "ORDER_PROOF_HASH_MISMATCH" || status === 409) return { kind: "stale_proof", retryable: false };
  if (status === 429) return { kind: "rate_limited", retryable: true };
  if (status === 400 || status === 403 || status === 413) return { kind: "invalid", retryable: false };
  return { kind: "unavailable", retryable: true };
}

export function orderState(answer: Readonly<{ status: number; body: unknown }> | null): ScreenState<OrderView> {
  if (answer === null) return { status: "problem", problem: { kind: "unavailable", retryable: true } };
  if (answer.status !== 200) return { status: "problem", problem: problemFor(answer.status, answer.body) };
  const order = readOrder(answer.body);
  return order === null ? { status: "problem", problem: { kind: "unavailable", retryable: true } } : { status: "ready", data: order };
}

export const orderHref = (orderId: string) => `/account/orders/${orderId}`;

export function formatInstant(value: string): string {
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? value : at.toISOString().replace("T", " ").replace(/:\d{2}\.\d{3}Z$/, " UTC");
}

/** Hex SHA-256 of what was downloaded. The customer approves the bytes they were shown, so the hash is of the bytes on screen, never a hash the server sent. */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** A data: URL of the PNG. The page CSP allows `img-src 'self' data:` and no blob:, so the proof is shown from a data URL and the policy is not widened. */
export function pngDataUrl(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (let at = 0; at < view.length; at += 0x8000) binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
  return `data:image/png;base64,${btoa(binary)}`;
}

/** A PNG starts with the eight signature bytes. A body that does not is never put in an image. */
export function looksLikePng(bytes: ArrayBuffer): boolean {
  const view = new Uint8Array(bytes);
  return view.length > 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, at) => view[at] === byte);
}
