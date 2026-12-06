"use client";
import "./zod-jitless";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CompositionReviewProjectionV1Schema } from "@vynvori/contracts";
import { Button } from "@/components/ui/button";
import { ApprovalStamp } from "@/components/home/stamp";
import { Tee } from "@/components/home/tee";
import { BAG_STORAGE_KEY } from "@/components/commerce/cart-model";
import { AddToBag, type AddResult } from "./add-to-bag";
import { addFailure, bagWithQuote, quoteFor, sizesFrom, type Answer, type Sizes } from "./add-to-bag-model";

type Loaded = { review: ReturnType<typeof CompositionReviewProjectionV1Schema.parse>; issues: { code: string; severity: string; layerId?: string }[] };
export type ReviewState = { status: "loading" } | { status: "error"; text: string } | { status: "ready"; value: Loaded };
/** M4 S11d: what the review shows for the bag, only while the commerce gate is open (null: exactly the M3 page). */
export type ReviewCommerce = Readonly<{ sizes: Sizes; onAdd: (medusaVariantId: string, sizeLabel: string) => Promise<AddResult> }> | null;

/** The one catalogue product this page sells (the S5 route serves only it, and the proof shows only this garment). */
const CATALOG_PATH = "/api/v1/catalog/black-oversized-tee";
/** Engineering bound on one answer, not a business value. */
const REQUEST_TIMEOUT_MS = 30_000;
async function call(path: string, init: RequestInit): Promise<Answer> {
  try {
    const response = await fetch(path, { ...init, cache: "no-store", credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    let body: unknown = null;
    try { body = await response.json(); } catch { /* read as unknown below */ }
    return { status: response.status, body };
  } catch { return null; }
}

/**
 * ED-03. Reads ONE immutable version; identity, validation and quote must carry the same compositionVersionId + scene hash.
 * `commerce` is the D14 gate, read per request by the page (M4 S11d): false renders the M3 review exactly, with no extra request.
 */
export function Review({ compositionId, versionId, commerce = false }: Readonly<{ compositionId: string; versionId: string; commerce?: boolean }>) {
  const [state, setState] = useState<ReviewState>({ status: "loading" });
  const invalid = !compositionId || !versionId;
  useEffect(() => {
    if (invalid) return;
    let cancelled = false;
    fetch(`/api/v1/compositions/${compositionId}/versions/${versionId}`, { cache: "no-store", credentials: "same-origin" })
      .then(async response => {
        const data: unknown = await response.json().catch(() => null);
        if (!response.ok || !data || typeof data !== "object") throw new Error(String(response.status));
        const parsed = CompositionReviewProjectionV1Schema.safeParse((data as { review?: unknown }).review);
        if (!parsed.success) throw new Error("shape");
        if (!cancelled) setState({ status: "ready", value: { review: parsed.data, issues: (data as { preflightIssues?: Loaded["issues"] }).preflightIssues ?? [] } });
      })
      .catch(() => { if (!cancelled) setState({ status: "error", text: "This version could not be opened. It may have expired or belong to another account." }); });
    return () => { cancelled = true; };
  }, [compositionId, versionId, invalid]);

  // M4 S11d: sizes from the catalogue projection, read only while the gate is open.
  const [sizes, setSizes] = useState<Sizes>({ status: "loading" });
  useEffect(() => {
    if (!commerce || invalid) return;
    let cancelled = false;
    void call(CATALOG_PATH, { method: "GET" }).then(answer => { if (!cancelled) setSizes(sizesFrom(answer)); });
    return () => { cancelled = true; };
  }, [commerce, invalid]);
  // One Idempotency-Key per size, kept only while there was no answer, so a retry after a lost answer replays the same quote
  // instead of issuing a second one; any answer frees it, and the next press is a new quote (a second, separate line).
  // Keyed by composition, version and size, so a key never replays for another version (react review HIGH-2).
  const keys = useRef(new Map<string, string>());
  const latest = useRef({ compositionId, versionId });
  useEffect(() => { latest.current = { compositionId, versionId }; }, [compositionId, versionId]);
  const onAdd = useCallback(async (medusaVariantId: string, sizeLabel: string): Promise<AddResult> => {
    const csrf = await call("/api/auth/csrf", { method: "GET" });
    if (csrf === null) return { kind: "failed", code: "UNAVAILABLE" };
    const token = csrf.status === 200 && csrf.body && typeof csrf.body === "object" ? (csrf.body as { csrfToken?: unknown }).csrfToken : null;
    if (typeof token !== "string" || token.length === 0) return { kind: "failed", code: "AUTH_REQUIRED" };
    const action = `${compositionId}:${versionId}:${medusaVariantId}`;
    let key = keys.current.get(action);
    if (!key) { key = crypto.randomUUID(); keys.current.set(action, key); }
    const answer = await call(`/api/v1/compositions/${compositionId}/quote`, {
      method: "POST", headers: { "content-type": "application/json", "x-vynvori-csrf": token, "idempotency-key": key },
      body: JSON.stringify({ compositionVersionId: versionId, medusaVariantId }),
    });
    // The key is freed only by a definite answer: a readable body below 500. No answer, a 5xx or an unreadable body keeps it, so
    // the next press replays the same quote instead of issuing a second one (react review MEDIUM-7).
    if (answer !== null && answer.status < 500 && answer.body !== null) keys.current.delete(action);
    if (answer?.status !== 200 && answer?.status !== 201) return { kind: "failed", code: addFailure(answer) };
    // The page moved to another version while this was in flight: never write the old version's line (react review HIGH-3).
    if (latest.current.compositionId !== compositionId || latest.current.versionId !== versionId) return { kind: "failed", code: "QUOTE_STALE" };
    const quote = quoteFor(answer, versionId, medusaVariantId);
    if (!quote) return { kind: "failed", code: "MISMATCH" };
    try {
      const next = bagWithQuote(window.sessionStorage.getItem(BAG_STORAGE_KEY), quote, compositionId, sizeLabel);
      if (next === null) return { kind: "failed", code: "BAG_FULL" };
      window.sessionStorage.setItem(BAG_STORAGE_KEY, next);
    } catch { return { kind: "failed", code: "STORAGE" }; }
    return { kind: "added" };
  }, [compositionId, versionId]);

  return <ReviewView compositionId={compositionId} versionId={versionId} invalid={invalid} state={state} commerce={commerce ? { sizes, onAdd } : null} />;
}

/** The review's markup for one state. Exported for the closed-gate golden test, which pins it to the M3 page. */
export function ReviewView({ compositionId, versionId, invalid, state, commerce }: Readonly<{
  compositionId: string; versionId: string; invalid: boolean; state: ReviewState; commerce: ReviewCommerce;
}>) {
  const ready = !invalid && state.status === "ready" ? state.value : null;
  const head = <>
    <p className="meta">Step 03 · Your proof</p>
    <h1 className="display d2">Check your<br />{" "}proof.</h1>
  </>;
  if (!ready) return (
    <section className="atelier ed proof-page" aria-label="Composition review">
      {head}
      {invalid && <p className="notice" role="alert">This review link is not valid.</p>}
      {!invalid && state.status === "loading" && <p role="status">Loading…</p>}
      {!invalid && state.status === "error" && <p className="notice" role="alert">{state.text}</p>}
      {!invalid && state.status !== "loading" && <p><Link className="button button-outline" href={invalid ? "/customize" : `/customize/${compositionId}`}>Back to editor</Link></p>}
    </section>
  );
  const { identity, validation, newUnfrozenEditsExist } = ready.review;
  // No customer approval exists in this release: the contract carries none, so the stamp space stays un-inked.
  const approved = false;
  return (
    <section className="ed proof-page" aria-label="Composition review">
      <div className="proof">
        <div className="proof-head">{head}</div>
        <div className="proof-sheet">
          <Crops />
          <div className="proof-top meta"><span>Proof · frozen version</span><span>{approved ? "Approved by you" : "Waiting for you"}</span></div>
          <div className="proof-fig">
            <Tee label="Black oversized T-shirt, front. The proof image is not available in this preview." overlay={<span className="slot">[ proof image ]<span className="sr-only"> not available yet</span></span>} />
            <div className="proof-stamp"><ApprovalStamp approved={approved} /></div>
          </div>
          <div className="proof-bar" aria-hidden="true"><i /><i /><i /><i /><i /><i /></div>
          <dl className="proof-meta">
            <div><dt className="meta">Composition version</dt><dd className="ed-hash">{identity.compositionVersionId}</dd></div>
            <div><dt className="meta">Scene hash (SHA-256)</dt><dd className="ed-hash">{identity.sceneHashSha256}</dd></div>
            <div><dt className="meta">Print profile</dt><dd className="ed-hash">{identity.printProfileVersion}</dd></div>
            <div><dt className="meta">Validation</dt><dd>{validation?.state === "blocked" ? "Blocked" : "Preview only"}</dd></div>
          </dl>
        </div>
        <aside className="proof-side">
          <p className="lede">This is the frozen version of your design. Look at position, edges and any lettering. Nothing is made until you approve it, and a person checks the print against it before anything ships.</p>
          {commerce
            ? <p className="notice">Preview only. Not approved for print. Print profile <strong>{identity.printProfileVersion}</strong> is a synthetic preview frame. No proof image exists in this release. Sandbox: no real payment is taken, and a person checks every print before anything is made.</p>
            : <p className="notice">Preview only. Not approved for print. Print profile <strong>{identity.printProfileVersion}</strong> is a synthetic preview frame. No proof image, quote or cart exists in this release.</p>}
          {newUnfrozenEditsExist && <p className="notice">You have newer edits that are not frozen. Editing starts a new version, and a new version needs a new proof.</p>}
          <section aria-labelledby="proof-issues">
            <h2 className="ed-h" id="proof-issues">Issues</h2>
            {ready.issues.length
              ? <ul className="ed-issues">{ready.issues.map((issue, index) => <li key={index} data-severity={issue.severity}>{issue.code}{issue.layerId ? ` (${issue.layerId})` : ""}</li>)}</ul>
              : <p className="ed-issues-none">No issues reported for this version.</p>}
          </section>
          {commerce && <AddToBag key={versionId} sizes={commerce.sizes} onAdd={commerce.onAdd}
            blocked={identity.compositionVersionId !== versionId ? "This proof does not match the version you opened. Reload the page."
              : validation?.state === "blocked" ? "This version has blocking issues. Fix them in the editor first." : null} />}
          <div className="proof-actions">
            <Button disabled>Approve this proof (unavailable)</Button>
            {!commerce && <Button disabled>Order — not available yet</Button>}
            <Link className="button button-outline" href={`/customize/${compositionId}`}>Back to editor</Link>
          </div>
          <p className="meta proof-foot">If you change the art after approving, you get a new proof to approve.</p>
        </aside>
      </div>
    </section>
  );
}

const Crops = () => <><i className="crop c1" aria-hidden="true" /><i className="crop c2" aria-hidden="true" /><i className="crop c3" aria-hidden="true" /><i className="crop c4" aria-hidden="true" /></>;
