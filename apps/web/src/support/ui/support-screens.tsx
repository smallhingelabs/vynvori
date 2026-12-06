/** @jsxRuntime automatic */
/** @jsxImportSource react */
// M8a SA11: the customer support screens. Presentational only: no hook, no request, no browser API. Each takes a ScreenState from support-model.ts and returns
// markup, so a fixture, a unit test and the three-engine browser run render the exact thing a customer sees. Callbacks are optional; the container
// (support-app.tsx) supplies them. Words a customer reads about their case are the server's `publicMessage` and notice text plus the fixed labels of the
// model: nothing here promises a time, an amount, a refund or an outcome. No staff, provider, evidence, idempotency or invoice field exists in any prop.
import type { ReactNode, Ref } from "react";
import { caseHref, formatInstant, type CaseItem, KIND_LABEL, noticesHref, type NoticeItem, type Page, PROBLEM_TEXT, type Problem, type ScreenState, STATE_LABEL, STATE_ORDER } from "./support-model";

/** `focusIndex`: the first item a "show more" added. It takes focus once (the container moves it), so a keyboard or screen-reader user lands on the new items and not on a button that has gone. */
export type ScreenActions = Readonly<{ onRetry?: (() => void) | undefined; onMore?: (() => void) | undefined; moreBusy?: boolean | undefined; focusIndex?: number | undefined; moreProblem?: Problem | null | undefined }>;
const focusProps = (actions: ScreenActions, index: number) => (actions.focusIndex === index ? { tabIndex: -1, "data-sp-focus": "true" } : {});

function Frame({ title, lead, titleRef, current, children }: Readonly<{ title: string; lead: string; titleRef?: Ref<HTMLHeadingElement> | undefined; current: "cases" | "notices"; children: ReactNode }>) {
  return <section className="sp" data-sp-screen={current}>
    <nav className="sp-nav" aria-label="Support">
      <ul role="list">
        <li><a href="/account/support" aria-current={current === "cases" ? "page" : undefined}>Your cases</a></li>
        <li><a href="/account/support/notices" aria-current={current === "notices" ? "page" : undefined}>Notices</a></li>
      </ul>
    </nav>
    <header className="sp-head">
      <p className="meta">Support</p>
      <h1 className="sp-title" tabIndex={-1} ref={titleRef}>{title}</h1>
      <p className="sp-lead">{lead}</p>
    </header>
    {children}
  </section>;
}

/** A problem is always announced once, in words, with what happened to the customer's data and a way to try again where trying again makes sense. */
export function ProblemBlock({ problem, onRetry }: Readonly<{ problem: Problem; onRetry?: (() => void) | undefined }>) {
  const words = PROBLEM_TEXT[problem.kind];
  return <div className="sp-problem" role="alert" data-sp-problem={problem.kind}>
    <h2 className="sp-h2">{words.title}</h2>
    <p>{words.body}</p>
    {problem.retryable && onRetry ? <button type="button" className="button button-outline" onClick={onRetry}>Try again</button> : null}
    {problem.kind === "sign_in" ? <p><a className="text-link" href="/account">Go to your account</a></p> : null}
  </div>;
}

function Loading({ what }: Readonly<{ what: string }>) {
  return <div className="sp-loading" role="status" data-sp-state="loading"><p>{what}</p></div>;
}

function StatePill({ state }: Readonly<{ state: CaseItem["state"] }>) {
  return <span className="sp-pill" data-sp-case-state={state}><span className="sr-only">Status: </span>{STATE_LABEL[state]}</span>;
}
const When = ({ value }: Readonly<{ value: string }>) => <time className="sp-when" dateTime={value}>{formatInstant(value)}</time>;

function More({ next, actions, label }: Readonly<{ next: string | null; actions: ScreenActions; label: string }>) {
  if (next === null) return null;
  return <div className="sp-more">
    {actions.moreProblem ? <p className="sp-error" role="alert" data-sp-problem={actions.moreProblem.kind}><strong>{PROBLEM_TEXT[actions.moreProblem.kind].title}.</strong> {PROBLEM_TEXT[actions.moreProblem.kind].body}</p> : null}
    <p><button type="button" className="button button-outline" aria-disabled={actions.moreBusy ? "true" : undefined} onClick={() => { if (!actions.moreBusy) actions.onMore?.(); }}>{actions.moreBusy ? "Loading…" : label}</button></p>
  </div>;
}

export function CaseListScreen({ state, actions = {}, titleRef }: Readonly<{ state: ScreenState<Page<CaseItem>>; actions?: ScreenActions; titleRef?: Ref<HTMLHeadingElement> | undefined }>) {
  return <Frame title="Your cases" lead="Reports about your designs and orders that a person on our team looks at. Only you can see them." titleRef={titleRef} current="cases">
    {state.status === "loading" ? <Loading what="Loading your cases." /> : null}
    {state.status === "empty" ? <div className="sp-empty" data-sp-state="empty"><h2 className="sp-h2">You have no cases</h2><p>When something needs a person to look at it, it appears here, with its status.</p></div> : null}
    {state.status === "problem" ? <ProblemBlock problem={state.problem} onRetry={actions.onRetry} /> : null}
    {state.status === "ready" ? <>
      <ul className="sp-list" role="list" data-sp-state="ready" aria-label="Your cases">
        {state.data.items.map((item, index) => <li key={item.caseId}><article className="sp-card" data-sp-kind={item.kind} {...focusProps(actions, index)}>
          <h2 className="sp-h2"><a className="sp-card-link" href={caseHref(item.caseId)}>{KIND_LABEL[item.kind]}<span className="sr-only">, {STATE_LABEL[item.state]}, opened {formatInstant(item.createdAt)}</span></a></h2>
          <p><StatePill state={item.state} /> <When value={item.createdAt} /></p>
          <p className="sp-message">{item.publicMessage}</p>
        </article></li>)}
      </ul>
      <More next={state.data.next} actions={actions} label="Show more cases" />
    </> : null}
  </Frame>;
}

export type ReplyForm = Readonly<{
  value: string; onChange: (value: string) => void; onSend: () => void;
  busy: boolean; problem: Problem | null; sent: boolean;
}>;

export function CaseDetailScreen({ state, reply, actions = {}, titleRef }: Readonly<{ state: ScreenState<CaseItem>; reply?: ReplyForm | undefined; actions?: ScreenActions; titleRef?: Ref<HTMLHeadingElement> | undefined }>) {
  const item = state.status === "ready" ? state.data : null;
  return <Frame title={item ? KIND_LABEL[item.kind] : "Your case"} lead={item ? "This is where your case stands. You can add a message while it is open." : "One case, its status and any messages you add."} titleRef={titleRef} current="cases">
    <p className="sp-back"><a className="text-link" href="/account/support">Back to your cases</a></p>
    {state.status === "loading" ? <Loading what="Loading your case." /> : null}
    {state.status === "problem" ? <ProblemBlock problem={state.problem} onRetry={actions.onRetry} /> : null}
    {item ? <>
      <section className="sp-panel" aria-labelledby="sp-status-h" data-sp-state="ready" data-sp-case-state={item.state}>
        <h2 className="sp-h2" id="sp-status-h">Where it stands</h2>
        <p className="sp-message">{item.publicMessage}</p>
        <ol className="sp-steps" role="list" aria-label="Case progress">
          {STATE_ORDER.map((step, index) => {
            const at = STATE_ORDER.indexOf(item.state);
            const here = step === item.state, done = index < at;
            return <li key={step} aria-current={here ? "step" : undefined} data-sp-step={here ? "current" : done ? "done" : "later"}>
              {STATE_LABEL[step]}<span className="sr-only">{here ? "" : done ? " (done)" : " (not yet)"}</span>
            </li>;
          })}
        </ol>
        <dl className="sp-facts">
          <div><dt>Status</dt><dd><StatePill state={item.state} /></dd></div>
          <div><dt>Opened</dt><dd><When value={item.createdAt} /></dd></div>
          <div><dt>Brand</dt><dd>{item.storefrontId}</dd></div>
        </dl>
        <p><a className="text-link" href={noticesHref(item.caseId)}>Notices about this case</a></p>
      </section>
      {item.state === "resolved"
        ? <div className="sp-note" data-sp-state="closed-case"><h2 className="sp-h2">This case is closed</h2><p>{PROBLEM_TEXT.closed_case.body}</p></div>
        : reply ? <ReplyBox reply={reply} /> : null}
    </> : null}
  </Frame>;
}

function ReplyBox({ reply }: Readonly<{ reply: ReplyForm }>) {
  return <section className="sp-panel" aria-labelledby="sp-reply-h" data-sp-reply>
    <h2 className="sp-h2" id="sp-reply-h">Add a message</h2>
    <div className="sp-field">
      <label htmlFor="sp-reply-text">Your message to the person reviewing this case</label>
      <textarea id="sp-reply-text" name="message" rows={5} value={reply.value} aria-describedby={reply.problem ? "sp-reply-hint sp-reply-error" : "sp-reply-hint"} aria-invalid={reply.problem ? "true" : undefined}
        onChange={event => reply.onChange(event.target.value)} readOnly={reply.busy} />
    </div>
    <p className="sp-hint" id="sp-reply-hint">Do not include passwords or card numbers.</p>
    {reply.problem ? <p className="sp-error" id="sp-reply-error" role="alert" data-sp-problem={reply.problem.kind}><strong>{PROBLEM_TEXT[reply.problem.kind].title}.</strong> {PROBLEM_TEXT[reply.problem.kind].body}</p> : null}
    <p><button type="button" className="button" aria-disabled={reply.busy || reply.value.trim().length === 0 ? "true" : undefined}
      onClick={() => { if (!reply.busy && reply.value.trim().length > 0) reply.onSend(); }}>{reply.busy ? "Sending…" : "Send message"}</button></p>
    <p className="sp-sent" role="status" data-sp-sent={reply.sent ? "true" : undefined}>{reply.sent ? "Your message was added to the case." : ""}</p>
  </section>;
}

export function NoticesScreen({ state, caseId, actions = {}, titleRef }: Readonly<{ state: ScreenState<Page<NoticeItem>>; caseId?: string | undefined; actions?: ScreenActions; titleRef?: Ref<HTMLHeadingElement> | undefined }>) {
  return <Frame title="Notices" lead={caseId ? "Notices about one case." : "Notices we have sent you about your cases, newest first."} titleRef={titleRef} current="notices">
    {caseId ? <p className="sp-back"><a className="text-link" href={caseHref(caseId)}>Back to the case</a> · <a className="text-link" href="/account/support/notices">Show every notice</a></p> : null}
    {state.status === "loading" ? <Loading what="Loading your notices." /> : null}
    {state.status === "empty" ? <div className="sp-empty" data-sp-state="empty"><h2 className="sp-h2">No notices</h2><p>A notice appears here when something changes on one of your cases.</p></div> : null}
    {state.status === "problem" ? <ProblemBlock problem={state.problem} onRetry={actions.onRetry} /> : null}
    {state.status === "ready" ? <>
      <ul className="sp-list" role="list" data-sp-state="ready" aria-label="Notices">
        {state.data.items.map((item, index) => <li key={item.noticeId}><article className="sp-card" data-sp-notice={item.templateKey} {...focusProps(actions, index)}>
          {item.rendered
            ? <><h2 className="sp-h2">{item.rendered.title}</h2><p className="sp-message">{item.rendered.body}</p>
              <p className="sp-meta">{item.rendered.brandName}{item.rendered.legalEntityLine ? ` · ${item.rendered.legalEntityLine}` : ""} · <When value={item.createdAt} /></p></>
            : <><h2 className="sp-h2">A notice that cannot be shown</h2><p className="sp-message">This notice could not be shown here. Your case is not changed.</p><p className="sp-meta"><When value={item.createdAt} /></p></>}
          <p><a className="text-link" href={caseHref(item.caseId)}>View the case</a></p>
        </article></li>)}
      </ul>
      <More next={state.data.next} actions={actions} label="Show more notices" />
    </> : null}
  </Frame>;
}
