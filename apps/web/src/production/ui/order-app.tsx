"use client";
// M5 S10: the client container of the customer order screen. It owns the requests (through order-client.ts, the one file that may call fetch) and the screen state,
// and hands both to the presentational screens. It reads one order and, for a line that owes an approval, shows the proof and records the customer's approval of
// exactly the bytes shown. Nothing here decides a production state or a label. An approval keeps its Idempotency-Key until the shown proof changes, so a retry
// after a lost answer is answered from the server's stored result and never counts twice. The customer's approval is not the quality check: the answer a
// success returns says the job goes back to a person, and the screen says the same.
import { useCallback, useEffect, useRef, useState } from "react";

import { approveProof, mintProofGrant, newKey, orderStatus, readProof } from "./order-client";
import { looksLikePng, orderState, owesApproval, pngDataUrl, problemFor, sha256Hex, type OrderView, type ScreenState } from "./order-model";
import { groupId, OrderScreen, type ProofUi } from "./order-screens";

type Proofs = Readonly<Record<string, ProofUi>>;

export function OrderApp({ orderId }: Readonly<{ orderId: string }>) {
  const [state, setState] = useState<ScreenState<OrderView>>({ status: "loading" });
  const [proofs, setProofs] = useState<Proofs>({});
  const generation = useRef(0);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const inFlight = useRef(new Set<string>());
  const keys = useRef(new Map<string, { sha256: string; key: string }>());

  const focusLine = useRef<string | null>(null);

  /** Sets one line's proof state and, unless told not to, asks for focus to move to that line's proof group once it has rendered (the control that was pressed may be gone). */
  const setProof = useCallback((lineId: string, proof: ProofUi, focus = true) => {
    if (focus) focusLine.current = lineId;
    setProofs(current => ({ ...current, [lineId]: proof }));
  }, []);
  useEffect(() => {
    const lineId = focusLine.current;
    if (lineId === null) return;
    focusLine.current = null;
    document.getElementById(groupId(lineId))?.focus();
  }, [proofs]);

  /** One read of the order. A newer call (a retry) or an unmount makes an older answer stale, and a stale answer is dropped. */
  const load = useCallback((quiet = false) => {
    const mine = ++generation.current;
    if (!quiet) setState({ status: "loading" });
    void orderStatus(orderId).then(answer => {
      if (generation.current !== mine) return;
      const next = orderState(answer);
      if (quiet && next.status !== "ready") return; // a failed refresh keeps what is on screen
      setState(next);
      if (next.status === "ready") {
        // A proof the customer approved stops hiding a NEWER proof the line now owes, and a proof no longer owed is not kept in memory.
        const lines = new Map(next.data.lines.map(line => [line.lineId, line]));
        setProofs(current => {
          const kept: Record<string, ProofUi> = {};
          for (const [lineId, proof] of Object.entries(current)) {
            const line = lines.get(lineId);
            if (line === undefined) continue;
            if (proof.status === "approved" && owesApproval(line)) continue;
            if (proof.status === "shown" && !owesApproval(line)) continue;
            kept[lineId] = proof;
          }
          return kept;
        });
      }
    });
  }, [orderId]);
  useEffect(() => { load(); return () => { generation.current += 1; }; }, [load]);

  const onView = useCallback((lineId: string) => {
    if (inFlight.current.has(lineId)) return;
    if (typeof crypto === "undefined" || !crypto.subtle) { setProof(lineId, { status: "failed", problem: { kind: "needs_secure_context", retryable: false } }); return; }
    inFlight.current.add(lineId);
    setProof(lineId, { status: "loading" });
    void (async () => {
      try {
        const grant = await mintProofGrant(orderId, lineId);
        if (grant === null || grant.status !== 201) {
          // The line no longer owes an approval (or is not ours): read the order again so the screen shows the truth, and say nothing about why.
          if (grant !== null && grant.status === 404) { setProof(lineId, { status: "idle" }); load(true); return; }
          setProof(lineId, { status: "failed", problem: grant === null ? { kind: "proof_unavailable", retryable: true } : problemFor(grant.status, grant.body) });
          return;
        }
        const token = (grant.body as { token?: unknown } | null)?.token;
        if (typeof token !== "string") { setProof(lineId, { status: "failed", problem: { kind: "proof_unavailable", retryable: true } }); return; }
        const proof = await readProof(orderId, lineId, token);
        if (proof === null || proof.bytes === null || !looksLikePng(proof.bytes)) {
          setProof(lineId, { status: "failed", problem: proof === null || proof.status === 200 || proof.status >= 500 ? { kind: "proof_unavailable", retryable: true } : problemFor(proof.status, null) });
          return;
        }
        setProof(lineId, { status: "shown", dataUrl: pngDataUrl(proof.bytes), sha256: await sha256Hex(proof.bytes), busy: false, problem: null });
      } catch {
        setProof(lineId, { status: "failed", problem: { kind: "proof_unavailable", retryable: true } }); // a hashing or decoding fault must not leave the line on "loading"
      } finally { inFlight.current.delete(lineId); }
    })();
  }, [orderId, load, setProof]);

  const onApprove = useCallback((lineId: string) => {
    const shown = proofs[lineId];
    if (!shown || shown.status !== "shown" || inFlight.current.has(lineId)) return;
    const held = keys.current.get(lineId);
    let key: string;
    try { key = held && held.sha256 === shown.sha256 ? held.key : newKey(); } catch { setProof(lineId, { ...shown, problem: { kind: "approve_unconfirmed", retryable: true } }); return; } // no secure context: nothing was sent
    keys.current.set(lineId, { sha256: shown.sha256, key });
    inFlight.current.add(lineId);
    setProof(lineId, { ...shown, busy: true, problem: null });
    void approveProof(orderId, lineId, shown.sha256, key).catch(() => null).then(answer => {
      inFlight.current.delete(lineId);
      if (answer !== null && answer.status >= 200 && answer.status < 300) { keys.current.delete(lineId); setProof(lineId, { status: "approved" }); load(true); return; }
      // No answer or a server fault: the approval may have been stored, so say that, never "nothing was changed". The same key makes the retry safe.
      const found = answer === null ? null : problemFor(answer.status, answer.body);
      if (found !== null && found.kind === "stale_proof") { keys.current.delete(lineId); setProof(lineId, { status: "failed", problem: found }); load(true); return; }
      setProof(lineId, { ...shown, busy: false, problem: found === null || found.kind === "unavailable" ? { kind: "approve_unconfirmed", retryable: true } : found });
    });
  }, [orderId, proofs, load, setProof]);

  return <OrderScreen state={state} proofs={proofs} actions={{ onRetry: () => { load(); titleRef.current?.focus(); }, onView, onApprove }} titleRef={titleRef} />;
}
