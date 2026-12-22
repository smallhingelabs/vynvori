/** @jsxRuntime automatic */
/** @jsxImportSource react */
// M5 S10: the customer order screen. Presentational only: no hook, no request, no browser API. It takes a ScreenState from order-model.ts and per-line proof state from
// the container (order-app.tsx) and returns markup, so a fixture, a unit test and the three-engine browser run render the exact thing a customer sees. The label of
// a line is the server's projection; nothing here chooses, upgrades or invents one, and no ETA, price, partner, staff or evidence field exists in any prop. The
// quality-check disclosure below is the same fixed copy for every brand: a brand look changes colour and type only.
import type { ReactNode, Ref } from "react";
import { formatInstant, LABEL_NOTE, owesApproval, PROBLEM_TEXT, QA_DISCLOSURE, type LineView, type OrderView, type Problem, type ScreenState } from "./order-model";

/** The state of the proof panel of one line. `shown` holds the bytes the customer is looking at (as a data URL) and the hash of exactly those bytes. */
export type ProofUi =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "shown"; dataUrl: string; sha256: string; busy: boolean; problem: Problem | null }>
  | Readonly<{ status: "approved" }>
  | Readonly<{ status: "failed"; problem: Problem }>;

export type OrderActions = Readonly<{
  onRetry?: (() => void) | undefined;
  onView?: ((lineId: string) => void) | undefined;
  onApprove?: ((lineId: string) => void) | undefined;
}>;

/** A problem is announced once, in words, with what happened to the customer's data and a way to try again where trying again makes sense. */
export function ProblemBlock({ problem, onRetry, level = "h2" }: Readonly<{ problem: Problem; onRetry?: (() => void) | undefined; level?: "h2" | "h4" }>) {
  const words = PROBLEM_TEXT[problem.kind];
  const Heading = level;
  return <div className="op-problem" role="alert" data-op-problem={problem.kind}>
    <Heading className="op-h2">{words.title}</Heading>
    <p>{words.body}</p>
    {problem.retryable && onRetry ? <button type="button" className="button button-outline" onClick={onRetry}>Try again</button> : null}
    {problem.kind === "sign_in" ? <p><a className="text-link" href="/account">Go to your account</a></p> : null}
  </div>;
}

export function Disclosure() {
  return <section className="op-panel" aria-labelledby="op-disclosure-h" data-op-disclosure="qa">
    <h2 className="op-h2" id="op-disclosure-h">{QA_DISCLOSURE.title}</h2>
    <ul className="op-points" role="list">{QA_DISCLOSURE.points.map(point => <li key={point}>{point}</li>)}</ul>
  </section>;
}

function Frame({ titleRef, children }: Readonly<{ titleRef?: Ref<HTMLHeadingElement> | undefined; children: ReactNode }>) {
  return <section className="op" data-op-screen="order">
    <p className="op-back"><a className="text-link" href="/account">Back to your account</a></p>
    <header className="op-head">
      <p className="meta">Your order</p>
      <h1 className="op-title" tabIndex={-1} ref={titleRef}>Where your order stands</h1>
      <p className="op-lead">Each item shows its own status. Nothing is printed until a person on our team has checked it.</p>
    </header>
    {children}
  </section>;
}

/** The id of a line's proof group, which takes focus after each state change of the proof. */
export const groupId = (lineId: string) => `op-group-${lineId}`;

/** What a screen reader hears when the proof state changes. It goes into one persistent live region per line, which exists before the text does. */
function announcement(line: LineView, proof: ProofUi): string {
  if (proof.status === "loading") return "Loading your proof.";
  if (proof.status === "shown") return proof.busy ? "Recording your approval." : "Your new proof is shown. Look at it, then approve it if it is right.";
  if (proof.status === "approved") return "Your approval is recorded. A person on our team now checks the proof.";
  if (proof.status === "failed") return `${PROBLEM_TEXT[proof.problem.kind].title}.`;
  return owesApproval(line) ? "A new proof is ready for your approval." : "";
}

function ProofPanel({ line, proof, actions }: Readonly<{ line: LineView; proof: ProofUi; actions: OrderActions }>) {
  const heading = `op-proof-${line.lineId}`;
  // tabIndex -1: the container moves focus here when the control the customer pressed goes away, so keyboard and screen-reader users are not dropped on the page.
  return <div className="op-proof" id={groupId(line.lineId)} tabIndex={-1} role="group" aria-labelledby={heading} data-op-proof={proof.status}>
    <h3 className="op-h3" id={heading}>Your new proof</h3>
    {proof.status === "idle" ? <>
      <p>Your design changed, so there is a new proof. Look at it before you approve it.</p>
      <p><button type="button" className="button" onClick={() => actions.onView?.(line.lineId)}>View the new proof</button></p>
    </> : null}
    {proof.status === "loading" ? <p data-op-state="loading">Loading your proof.</p> : null}
    {proof.status === "shown" ? <>
      <img className="op-image" src={proof.dataUrl} alt="Your print proof: how your design will be printed on this item." />
      <p className="op-hint">Proof fingerprint: <code>{proof.sha256.slice(0, 12)}</code>. Approving records that you saw this exact proof.</p>
      {proof.problem ? <ProblemBlock problem={proof.problem} level="h4" /> : null}
      <p><button type="button" className="button" aria-disabled={proof.busy ? "true" : undefined} onClick={() => { if (!proof.busy) actions.onApprove?.(line.lineId); }}>{proof.busy ? "Recording your approval…" : "I approve this proof"}</button></p>
      <p className="op-hint">If this proof is not right, do not approve it. <a className="text-link" href="/account/support">Open a support case</a> and say what is wrong.</p>
    </> : null}
    {proof.status === "approved" ? <p className="op-ok" data-op-state="approved">Thank you. Your approval is recorded. A person on our team now checks the proof before anything is printed.</p> : null}
    {proof.status === "failed" ? <ProblemBlock problem={proof.problem} level="h4" onRetry={proof.problem.retryable ? () => actions.onView?.(line.lineId) : undefined} /> : null}
  </div>;
}

function LineCard({ line, index, proof, actions }: Readonly<{ line: LineView; index: number; proof: ProofUi; actions: OrderActions }>) {
  const owes = owesApproval(line) && proof.status !== "approved";
  return <li><article className="op-card" data-op-label={line.label} data-op-line={line.lineId}>
    <h2 className="op-h2">Item {index + 1}</h2>
    <p><span className="op-pill"><span className="op-sr">Status: </span>{line.label}</span></p>
    <p className="op-note">{LABEL_NOTE[line.label]}</p>
    <p className="op-hint">Updated <time dateTime={line.updatedAt}>{formatInstant(line.updatedAt)}</time></p>
    <p className="op-sr" role="status" aria-live="polite" data-op-live>{announcement(line, proof)}</p>
    {owes || proof.status === "approved" ? <ProofPanel line={line} proof={proof} actions={actions} /> : null}
  </article></li>;
}

export function OrderScreen({ state, proofs = {}, actions = {}, titleRef }: Readonly<{ state: ScreenState<OrderView>; proofs?: Readonly<Record<string, ProofUi>>; actions?: OrderActions; titleRef?: Ref<HTMLHeadingElement> | undefined }>) {
  return <Frame titleRef={titleRef}>
    {state.status === "loading" ? <div className="op-loading" role="status" data-op-state="loading"><p>Loading your order.</p></div> : null}
    {state.status === "problem" ? <ProblemBlock problem={state.problem} onRetry={actions.onRetry} /> : null}
    {state.status === "ready" ? <ul className="op-list" role="list" data-op-state="ready" aria-label="Items in this order">
      {state.data.lines.map((line, index) => <LineCard key={line.lineId} line={line} index={index} proof={proofs[line.lineId] ?? { status: "idle" }} actions={actions} />)}
    </ul> : null}
    <Disclosure />
  </Frame>;
}
