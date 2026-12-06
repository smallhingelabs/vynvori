"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { Sizes } from "./add-to-bag-model";

/**
 * M4 S11d: "Add to bag" on the proof review page, shown only while the commerce gate is open (the page passes no props otherwise
 * and the review renders exactly as before). Presentational plus its own choice state: the size list is the catalogue
 * projection's, the add itself (quote, then bag) is the review's `onAdd`, which owns every network call (review.tsx is the
 * editor file allowed to call `fetch`).
 */
export type AddResult = Readonly<{ kind: "added" } | { kind: "failed"; code: string }>;
type Phase = Readonly<{ kind: "idle" } | { kind: "adding" } | { kind: "added" } | { kind: "failed"; code: string }>;

const FAILURE: Readonly<Record<string, string>> = {
  AUTH_REQUIRED: "Sign in to add this to your bag.", REAUTH_REQUIRED: "Your sign-in needs to be confirmed again.",
  COMMERCE_SETUP_REQUIRED: "Finish setting up your account first.", QUOTE_STALE: "This version changed since you opened it. Reload the page.",
  COMPOSITION_INVALID: "This design cannot be priced in that size.", PRINT_PROFILE_UNAPPROVED: "This design cannot be priced yet: its print profile is not approved.",
  NOT_FOUND: "This version could not be found.", RATE_LIMITED: "Too many tries. Wait a moment, then try again.",
  MISMATCH: "The price did not match this proof. Reload the page and try again.", BAG_FULL: "Your bag is full. Check out or remove something first.",
  STORAGE: "Your browser did not let this page keep your bag.",
};
const SIGN_IN = new Set(["AUTH_REQUIRED", "REAUTH_REQUIRED", "COMMERCE_SETUP_REQUIRED"]);

export function AddToBag({ sizes, blocked, onAdd }: Readonly<{
  sizes: Sizes; blocked: string | null; onAdd: (medusaVariantId: string, sizeLabel: string) => Promise<AddResult>;
}>) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [missing, setMissing] = useState(false);
  const busy = useRef(false), mounted = useRef(true), result = useRef<HTMLParagraphElement | null>(null), group = useRef<HTMLFieldSetElement | null>(null);
  useEffect(() => () => { mounted.current = false; }, []);
  useEffect(() => { if (phase.kind === "added" || phase.kind === "failed") result.current?.focus(); }, [phase.kind]);

  const choices = sizes.status === "ready" ? sizes.sizes : [];
  const add = () => {
    if (busy.current || blocked) return;
    const size = choices.find(choice => choice.medusaVariantId === chosen && choice.available);
    if (!size) { setMissing(true); group.current?.querySelector<HTMLInputElement>("input:not(:disabled)")?.focus(); return; }
    busy.current = true;
    setPhase({ kind: "adding" });
    onAdd(size.medusaVariantId, size.sizeLabel)
      .then(outcome => outcome, () => ({ kind: "failed", code: "UNAVAILABLE" }) as const)
      .then(outcome => { busy.current = false; if (mounted.current) setPhase(outcome.kind === "added" ? { kind: "added" } : { kind: "failed", code: outcome.code }); });
  };

  const status = <p className="sr-only" role="status">{phase.kind === "adding" ? "Adding to your bag." : sizes.status === "loading" ? "Loading sizes." : ""}</p>;
  if (sizes.status === "unavailable") return <div className="proof-bag">{status}<p className="notice">Adding to the bag is not available right now.</p></div>;
  return (
    <div className="proof-bag">
      {status}
      <fieldset ref={group} aria-describedby={[missing ? "proof-size-problem" : "", blocked ? "proof-bag-blocked" : ""].filter(Boolean).join(" ") || undefined}>
        <legend className="ed-h">Size</legend>
        {sizes.status === "loading" && <p className="meta" aria-hidden="true">Loading sizes…</p>}
        {choices.map(choice => {
          const id = `proof-size-${choice.medusaVariantId}`;
          return <div className="proof-size" key={choice.medusaVariantId}>
            <input type="radio" id={id} name="proof-size" value={choice.medusaVariantId} disabled={!choice.available || phase.kind === "adding"}
              checked={chosen === choice.medusaVariantId} onChange={() => { setChosen(choice.medusaVariantId); setMissing(false); }}
              aria-invalid={missing || undefined} />
            <label htmlFor={id}>{choice.sizeLabel}{choice.available ? "" : " (not available)"}</label>
          </div>;
        })}
        {missing && <p className="notice" id="proof-size-problem">Choose a size.</p>}
      </fieldset>
      {blocked && <p className="notice" id="proof-bag-blocked">{blocked}</p>}
      <Button onClick={add} disabled={sizes.status !== "ready" || phase.kind === "adding"} aria-disabled={blocked ? true : undefined}>
        {phase.kind === "added" ? "Add another to bag" : "Add to bag"}
      </Button>
      {phase.kind === "added" && <p className="meta" tabIndex={-1} ref={result}>Added to your bag. <Link href="/cart">Go to your bag</Link></p>}
      {phase.kind === "failed" && <p className="notice" role="alert" tabIndex={-1} ref={result}>
        {FAILURE[phase.code] ?? "This could not be added to your bag right now. Try again."}
        {SIGN_IN.has(phase.code) && <> <Link href="/account">Go to your account</Link></>}
      </p>}
    </div>
  );
}
