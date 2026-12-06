"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { Sizes } from "./add-to-bag-model";

/**
 * M4 S11d: "Add to bag" on the proof review page, shown only while the commerce gate is open (the page passes no props otherwise
 * and the review renders exactly as before). Presentational plus its own choice state: the size list is the catalogue
 * projection's, the add itself (quote, then bag) is the review's `onAdd`, which owns every network call (review.tsx is the
 * editor file allowed to call `fetch`). The review remounts this per version (`key`), so no choice or result outlives it.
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
  const [said, setSaid] = useState("");
  const busy = useRef(false), mounted = useRef(false), result = useRef<HTMLParagraphElement | null>(null), group = useRef<HTMLFieldSetElement | null>(null);
  // Set on every mount, so a StrictMode or Activity remount does not leave it false (react review HIGH-1).
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (phase.kind === "added" || phase.kind === "failed") result.current?.focus(); }, [phase.kind]);

  const choices = sizes.status === "ready" ? sizes.sizes : [];
  const add = () => {
    if (busy.current) return;
    // A press while blocked says why (a11y review HIGH-1); the reason is also the button's description.
    if (blocked) { setSaid(blocked); return; }
    const size = choices.find(choice => choice.medusaVariantId === chosen && choice.available);
    if (!size) { setMissing(true); setSaid("Choose a size."); group.current?.querySelector<HTMLInputElement>("input:not(:disabled)")?.focus(); return; }
    busy.current = true;
    setSaid("Adding to your bag.");
    setPhase({ kind: "adding" });
    onAdd(size.medusaVariantId, size.sizeLabel)
      .then(outcome => outcome, () => ({ kind: "failed", code: "UNAVAILABLE" }) as const)
      .then(outcome => {
        busy.current = false;
        if (!mounted.current) return;
        setSaid("");
        setPhase(outcome.kind === "added" ? { kind: "added" } : { kind: "failed", code: outcome.code });
      });
  };
  const adding = phase.kind === "adding";
  const describedBy = (...ids: (string | false)[]) => ids.filter(Boolean).join(" ") || undefined;

  return (
    <div className="proof-bag">
      <p className="sr-only" role="status">{said}</p>
      {sizes.status === "unavailable" ? <p className="notice">Adding to the bag is not available right now.</p> : <>
        <fieldset ref={group} role="radiogroup" aria-required="true" aria-invalid={missing || undefined} aria-describedby={describedBy(missing && "proof-size-problem")}>
          <legend className="ed-h">Size</legend>
          {sizes.status === "loading" && <p className="meta">Loading sizes…</p>}
          {choices.map(choice => (
            <div className="proof-size" key={choice.medusaVariantId}>
              <label>
                <input type="radio" name="proof-size" value={choice.medusaVariantId} disabled={!choice.available || adding}
                  checked={chosen === choice.medusaVariantId} aria-describedby={describedBy(missing && "proof-size-problem")}
                  onChange={() => { setChosen(choice.medusaVariantId); setMissing(false); if (phase.kind !== "adding") setPhase({ kind: "idle" }); }} />
                {" "}{choice.sizeLabel}{choice.available ? "" : " (not available)"}
              </label>
            </div>
          ))}
          {missing && <p className="notice" id="proof-size-problem">Choose a size.</p>}
        </fieldset>
        {blocked && <p className="notice" id="proof-bag-blocked">{blocked}</p>}
        {/* aria-disabled, not disabled, while blocked or adding: focus stays on the button (a11y review MEDIUM-5); `busy` guards it. */}
        <Button onClick={add} disabled={sizes.status !== "ready"} aria-disabled={blocked || adding ? true : undefined}
          aria-describedby={describedBy(!!blocked && "proof-bag-blocked")}>
          {phase.kind === "added" ? "Add another to bag" : "Add to bag"}
        </Button>
        {phase.kind === "added" && <p className="notice" tabIndex={-1} ref={result}>Added to your bag. <Link href="/cart">Go to your bag</Link></p>}
        {phase.kind === "failed" && <p className="notice" tabIndex={-1} ref={result}>
          {FAILURE[phase.code] ?? "This could not be added to your bag right now. Try again."}
          {SIGN_IN.has(phase.code) && <> <Link href="/account">Go to your account</Link></>}
        </p>}
      </>}
    </div>
  );
}
