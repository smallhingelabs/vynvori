"use client";
import "./zod-jitless";
import { useEffect, useState } from "react";
import Link from "next/link";
import { CompositionReviewProjectionV1Schema } from "@vynvori/contracts";
import { Button } from "@/components/ui/button";
import { ApprovalStamp } from "@/components/home/stamp";
import { Tee } from "@/components/home/tee";

type Loaded = { review: ReturnType<typeof CompositionReviewProjectionV1Schema.parse>; issues: { code: string; severity: string; layerId?: string }[] };
/** ED-03. Reads ONE immutable version; identity, validation and (future) quote must carry the same compositionVersionId + scene hash. */
export function Review({ compositionId, versionId }: Readonly<{ compositionId: string; versionId: string }>) {
  const [state, setState] = useState<{ status: "loading" } | { status: "error"; text: string } | { status: "ready"; value: Loaded }>({ status: "loading" });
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
          <p className="notice">Preview only. Not approved for print. Print profile <strong>{identity.printProfileVersion}</strong> is a synthetic preview frame. No proof image, quote or cart exists in this release.</p>
          {newUnfrozenEditsExist && <p className="notice">You have newer edits that are not frozen. Editing starts a new version, and a new version needs a new proof.</p>}
          <section aria-labelledby="proof-issues">
            <h2 className="ed-h" id="proof-issues">Issues</h2>
            {ready.issues.length
              ? <ul className="ed-issues">{ready.issues.map((issue, index) => <li key={index} data-severity={issue.severity}>{issue.code}{issue.layerId ? ` (${issue.layerId})` : ""}</li>)}</ul>
              : <p className="ed-issues-none">No issues reported for this version.</p>}
          </section>
          <div className="proof-actions">
            <Button disabled>Approve this proof (unavailable)</Button>
            <Button disabled>Order — not available yet</Button>
            <Link className="button button-outline" href={`/customize/${compositionId}`}>Back to editor</Link>
          </div>
          <p className="meta proof-foot">If you change the art after approving, you get a new proof to approve.</p>
        </aside>
      </div>
    </section>
  );
}

const Crops = () => <><i className="crop c1" aria-hidden="true" /><i className="crop c2" aria-hidden="true" /><i className="crop c3" aria-hidden="true" /><i className="crop c4" aria-hidden="true" /></>;
