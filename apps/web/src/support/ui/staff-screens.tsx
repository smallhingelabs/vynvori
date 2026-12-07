/** @jsxRuntime automatic */
/** @jsxImportSource react */
// M8a SA11 (staff): the staff support screens. Presentational only: no hook, no request, no browser API. Each takes a StaffScreen state from staff-model.ts and
// returns markup, so a fixture, a unit test and the three-engine browser run render exactly what staff see. Callbacks are optional; the container (staff-app.tsx)
// supplies them. Nothing here decides a state, a refund, a credit or an outcome: the screens show what the routes returned and offer only the commands that need no
// fresh sign-in check (assign, move, note, escalate). The decisions that need one (authorize a remedy, record a dry run, propose or approve a reconciliation outcome,
// decide a quarantine) have no control here: the routes ask the database, which denies them until that check exists, and a control that always fails would mislead.
import type { ReactNode, Ref } from "react";
import {
  CASE_STATES, formatInstant, isResolved, problemBody, STAFF_INBOX_HREF, STAFF_KIND_LABEL, STAFF_PROBLEM_TEXT, STAFF_STATE_LABEL, staffCaseHref, TRANSITION_TARGETS,
  type CaseDetail, type InboxRow, type Page, type ReconciliationView, type RemedyView, type StaffEvidence, type StaffNotice, type StaffProblem, type StaffScreen, type StaffState,
} from "./staff-model";

export type StaffActions = Readonly<{ onRetry?: (() => void) | undefined; onMore?: (() => void) | undefined; moreBusy?: boolean | undefined; focusIndex?: number | undefined; moreProblem?: StaffProblem | null | undefined }>;
const focusProps = (actions: StaffActions, index: number) => (actions.focusIndex === index ? { tabIndex: -1, "data-sp-focus": "true" } : {});

function Frame({ title, lead, titleRef, children }: Readonly<{ title: string; lead: string; titleRef?: Ref<HTMLHeadingElement> | undefined; children: ReactNode }>) {
  return <section className="sp sp-staff" data-sp-screen="staff">
    <nav className="sp-nav" aria-label="Staff support"><ul role="list"><li><a href={STAFF_INBOX_HREF}>Case inbox</a></li></ul></nav>
    <header className="sp-head">
      <p className="meta">Staff · support</p>
      <h1 className="sp-title" tabIndex={-1} ref={titleRef}>{title}</h1>
      <p className="sp-lead">{lead}</p>
    </header>
    {children}
  </section>;
}

export function StaffProblemBlock({ problem, onRetry, level = 2 }: Readonly<{ problem: StaffProblem; onRetry?: (() => void) | undefined; level?: 2 | 4 }>) {
  const Heading = level === 4 ? "h4" : "h2";
  return <div className="sp-problem" role="alert" data-sp-problem={problem.kind}>
    <Heading className="sp-h2">{STAFF_PROBLEM_TEXT[problem.kind].title}</Heading>
    <p>{problemBody(problem)}</p>
    {problem.retryable && onRetry ? <button type="button" className="button button-outline" onClick={onRetry}>Try again</button> : null}
  </div>;
}
const Loading = ({ what }: Readonly<{ what: string }>) => <div className="sp-loading" role="status" data-sp-state="loading"><p>{what}</p></div>;
const When = ({ value }: Readonly<{ value: string }>) => <time className="sp-when" dateTime={value}>{formatInstant(value)}</time>;
const StatePill = ({ state }: Readonly<{ state: StaffState }>) => <span className="sp-pill" data-sp-case-state={state}><span className="sr-only">Status: </span>{STAFF_STATE_LABEL[state]}</span>;
const shortId = (id: string) => id.slice(0, 8);

// ---------- inbox ----------

export type InboxFilter = Readonly<{ value: string; onChange: (value: string) => void; onApply: () => void }>;

export function StaffInboxScreen({ state, filter, actions = {}, titleRef }: Readonly<{ state: StaffScreen<Page<InboxRow>>; filter?: InboxFilter | undefined; actions?: StaffActions; titleRef?: Ref<HTMLHeadingElement> | undefined }>) {
  return <Frame title="Case inbox" lead="Cases for this brand. Opening a case is recorded in the audit log." titleRef={titleRef}>
    {filter ? <div className="sp-panel sp-filter" role="group" aria-labelledby="sp-filter-h">
      <h2 className="sp-h2" id="sp-filter-h">Filter</h2>
      <div className="sp-field">
        <label htmlFor="sp-filter-state">Show cases that are</label>
        <select id="sp-filter-state" value={filter.value} onChange={event => filter.onChange(event.target.value)}>
          <option value="">In any state</option>
          {CASE_STATES.map(value => <option key={value} value={value}>{STAFF_STATE_LABEL[value]}</option>)}
        </select>
      </div>
      <p><button type="button" className="button button-outline" onClick={filter.onApply}>Apply filter</button></p>
    </div> : null}
    {state.status === "loading" || state.status === "idle" ? <Loading what="Loading the inbox." /> : null}
    {state.status === "empty" ? <div className="sp-empty" data-sp-state="empty"><h2 className="sp-h2">No cases</h2><p>No case matches. When one is opened it appears here.</p></div> : null}
    {state.status === "problem" ? <StaffProblemBlock problem={state.problem} onRetry={actions.onRetry} /> : null}
    {state.status === "ready" ? <>
      <ul className="sp-list" role="list" data-sp-state="ready" aria-label="Cases">
        {state.data.items.map((item, index) => <li key={item.caseId}><article className="sp-card" data-sp-kind={item.kind} {...focusProps(actions, index)}>
          <h2 className="sp-h2"><a className="sp-card-link" href={staffCaseHref(item.caseId)}>{STAFF_KIND_LABEL[item.kind]}<span className="sr-only">, {STAFF_STATE_LABEL[item.state]}, case {shortId(item.caseId)}</span></a></h2>
          <p><StatePill state={item.state} /> <When value={item.createdAt} /></p>
          <p className="sp-meta">Case {shortId(item.caseId)} · {item.assigneeProfileId ? `Assigned to ${shortId(item.assigneeProfileId)}` : "Unassigned"} · Revision {item.revision}</p>
        </article></li>)}
      </ul>
      {state.data.next === null ? null : <div className="sp-more">
        {actions.moreProblem ? <p className="sp-error" role="alert" data-sp-problem={actions.moreProblem.kind}><strong>{STAFF_PROBLEM_TEXT[actions.moreProblem.kind].title}.</strong> {problemBody(actions.moreProblem)}</p> : null}
        <p><button type="button" className="button button-outline" aria-disabled={actions.moreBusy ? "true" : undefined} onClick={() => { if (!actions.moreBusy) actions.onMore?.(); }}>{actions.moreBusy ? "Loading…" : "Show more cases"}</button></p>
      </div>}
    </> : null}
  </Frame>;
}

// ---------- case ----------

export type Section<T> = Readonly<{ state: StaffScreen<T>; onLoad: () => void }>;
export type CommandField = Readonly<{ name: string; label: string; kind: "text" | "textarea" | "select"; hint?: string; options?: readonly (readonly [string, string])[] }>;
export type CommandForm = Readonly<{ values: Readonly<Record<string, string>>; onChange: (name: string, value: string) => void; onSend: () => void; ready: boolean; busy: boolean; problem: StaffProblem | null; done: boolean }>;
export type CaseForms = Readonly<{ assign: CommandForm; transition: CommandForm; note: CommandForm; escalate: CommandForm }>;
export type CaseSections = Readonly<{ evidence: Section<readonly StaffEvidence[]>; notices: Section<readonly StaffNotice[]>; remedy: Section<RemedyView>; reconciliation: Section<ReconciliationView> }>;

function CommandPanel({ id, title, lead, fields, form, send, doneText }: Readonly<{ id: string; title: string; lead: string; fields: readonly CommandField[]; form: CommandForm; send: string; doneText: string }>) {
  const blocked = form.busy || !form.ready;
  return <section className="sp-panel" aria-labelledby={`${id}-h`} data-sp-command={id}>
    <h3 className="sp-h2" id={`${id}-h`}>{title}</h3>
    <p className="sp-hint" id={`${id}-lead`}>{lead}</p>
    {fields.map(field => <div className="sp-field" key={field.name}>
      <label htmlFor={`${id}-${field.name}`}>{field.label}</label>
      {field.kind === "textarea"
        ? <textarea id={`${id}-${field.name}`} rows={4} value={form.values[field.name] ?? ""} readOnly={form.busy} aria-describedby={field.hint ? `${id}-${field.name}-hint` : `${id}-lead`} onChange={event => form.onChange(field.name, event.target.value)} />
        : field.kind === "select"
          ? <select id={`${id}-${field.name}`} value={form.values[field.name] ?? ""} disabled={form.busy} onChange={event => form.onChange(field.name, event.target.value)}>{(field.options ?? []).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
          : <input id={`${id}-${field.name}`} type="text" value={form.values[field.name] ?? ""} readOnly={form.busy} autoComplete="off" spellCheck={false} aria-describedby={field.hint ? `${id}-${field.name}-hint` : `${id}-lead`} onChange={event => form.onChange(field.name, event.target.value)} />}
      {field.hint ? <p className="sp-hint" id={`${id}-${field.name}-hint`}>{field.hint}</p> : null}
    </div>)}
    {form.problem ? <p className="sp-error" role="alert" data-sp-problem={form.problem.kind}><strong>{STAFF_PROBLEM_TEXT[form.problem.kind].title}.</strong> {problemBody(form.problem)}</p> : null}
    <p><button type="button" className="button" aria-disabled={blocked ? "true" : undefined} onClick={() => { if (!blocked) form.onSend(); }}>{form.busy ? "Sending…" : send}</button></p>
    <p className="sp-sent" role="status" data-sp-sent={form.done ? "true" : undefined}>{form.done ? doneText : ""}</p>
  </section>;
}

function SectionBlock<T>({ id, title, lead, loadLabel, section, children }: Readonly<{ id: string; title: string; lead: string; loadLabel: string; section: Section<T>; children: (data: T) => ReactNode }>) {
  const { state } = section;
  return <section className="sp-panel" aria-labelledby={`${id}-h`} data-sp-section={id} data-sp-section-state={state.status}>
    <h3 className="sp-h2" id={`${id}-h`} tabIndex={-1}>{title}</h3>
    <p className="sp-hint">{lead}</p>
    {state.status === "idle" ? <p><button type="button" className="button button-outline" onClick={section.onLoad}>{loadLabel}</button></p> : null}
    {state.status === "loading" ? <Loading what={`Loading ${title.toLowerCase()}.`} /> : null}
    {state.status === "empty" ? <p data-sp-state="empty">Nothing is recorded here.</p> : null}
    {state.status === "problem" ? <StaffProblemBlock problem={state.problem} onRetry={section.onLoad} level={4} /> : null}
    {state.status === "ready" ? <div data-sp-state="ready">{children(state.data)}</div> : null}
  </section>;
}

const Dl = ({ rows }: Readonly<{ rows: readonly (readonly [string, ReactNode])[] }>) => <dl className="sp-facts">{rows.map(([term, value]) => <div key={term}><dt>{term}</dt><dd>{value}</dd></div>)}</dl>;
const dash = (value: string | number | null) => (value === null ? "None" : String(value));

export function StaffCaseScreen({ state, forms, sections, actions = {}, titleRef }: Readonly<{ state: StaffScreen<CaseDetail>; forms?: CaseForms | undefined; sections?: CaseSections | undefined; actions?: StaffActions; titleRef?: Ref<HTMLHeadingElement> | undefined }>) {
  const detail = state.status === "ready" ? state.data : null, item = detail?.case ?? null;
  return <Frame title={item ? STAFF_KIND_LABEL[item.kind] : "Case"} lead={item ? `Case ${shortId(item.caseId)}. Every read here is recorded in the audit log.` : "One case, its timeline and what staff can do with it."} titleRef={titleRef}>
    <p className="sp-back"><a className="text-link" href={STAFF_INBOX_HREF}>Back to the inbox</a></p>
    {state.status === "loading" || state.status === "idle" ? <Loading what="Loading the case." /> : null}
    {state.status === "problem" ? <StaffProblemBlock problem={state.problem} onRetry={actions.onRetry} /> : null}
    {item && detail ? <>
      <section className="sp-panel" aria-labelledby="sp-summary-h" data-sp-state="ready" data-sp-case-state={item.state}>
        <h2 className="sp-h2" id="sp-summary-h">Summary</h2>
        <Dl rows={[
          ["Status", <StatePill state={item.state} key="s" />], ["Revision", String(item.revision)], ["Assignee", item.assigneeProfileId ?? "Unassigned"], ["Brand", item.storefrontId],
          ["Customer profile", item.ownerProfileId], ["Subject", item.subjectRef], ["Source", item.sourceRef ? `${item.sourceKind} · ${item.sourceRef}` : item.sourceKind],
          ["Project", dash(item.projectId)], ["Package", dash(item.packageId)], ["Previous case", item.previousCaseId ? <a className="text-link" href={staffCaseHref(item.previousCaseId)} key="p">{shortId(item.previousCaseId)}</a> : "None"],
          ["Opened", <When value={item.createdAt} key="c" />], ["Updated", <When value={item.updatedAt} key="u" />],
        ]} />
        {isResolved(item.state) ? <p className="sp-hint" data-sp-state="closed-case">This case is resolved.</p> : null}
      </section>
      {forms ? <section className="sp-group" aria-labelledby="sp-commands-h" data-sp-group="commands">
        <h2 className="sp-h2" id="sp-commands-h">Commands</h2>
        <p className="sp-hint">Each command names the revision you are looking at ({item.revision}). If the case changed meanwhile it is refused and reloaded.</p>
        <CommandPanel id="sp-assign" title="Assign" lead="Give the case to one person by their profile id." fields={[{ name: "assignee", label: "Assignee profile id", kind: "text", hint: "The id of a person who may read this brand's cases." }]} form={forms.assign} send="Assign case" doneText="The case was assigned." />
        <CommandPanel id="sp-transition" title="Move to a state" lead="Move the case along its states. Assigning is done above." fields={[
          { name: "toState", label: "New state", kind: "select", options: [["", "Choose a state"], ...TRANSITION_TARGETS.map(value => [value, STAFF_STATE_LABEL[value]] as const)] },
          { name: "reason", label: "Reason code", kind: "text", hint: "Lower-case words and underscores, for example needs_more_detail." }]} form={forms.transition} send="Move case" doneText="The case was moved." />
        <CommandPanel id="sp-note" title="Add an internal note" lead="Only staff see a note. The customer never does." fields={[{ name: "body", label: "Note", kind: "textarea" }]} form={forms.note} send="Add note" doneText="The note was added." />
      </section> : null}
      <section className="sp-panel" aria-labelledby="sp-timeline-h" data-sp-section="timeline">
        <h2 className="sp-h2" id="sp-timeline-h">Timeline</h2>
        <ol className="sp-timeline" role="list">
          {detail.events.map(event => <li key={event.seq}>
            <p><strong>{event.eventKind}</strong> · {event.fromState ? `${STAFF_STATE_LABEL[event.fromState]} to ` : "Started as "}{STAFF_STATE_LABEL[event.toState]}</p>
            <p className="sp-meta">{event.actorKind}{event.actorRef ? ` ${event.actorRef}` : ""} · reason {event.reasonCode} · <When value={event.at} /></p>
          </li>)}
        </ol>
      </section>
      {sections ? <>
        <h2 className="sp-h2" id="sp-records-h">Records</h2>
        <SectionBlock id="sp-evidence" title="Evidence" lead="Messages, notes and files attached to the case. Loading it is recorded as its own audit read." loadLabel="Load evidence" section={sections.evidence}>
          {rows => <ul className="sp-list" role="list">{rows.map(row => <li key={row.evidenceId}><article className="sp-card">
            <p><strong>{row.kind}</strong> · {row.visibility} · from {row.addedByKind}{row.addedByRef ? ` ${row.addedByRef}` : ""} · <When value={row.at} /></p>
            {row.body ? <p className="sp-message" dir="auto">{row.body}</p> : null}
            {row.sha256 ? <p className="sp-meta">sha256 {row.sha256}</p> : null}
          </article></li>)}</ul>}
        </SectionBlock>
        <SectionBlock id="sp-notices" title="Notices" lead="Whether each notice to the customer was delivered. The recipient and the text are not shown." loadLabel="Load notices" section={sections.notices}>
          {rows => <ul className="sp-list" role="list">{rows.map(row => <li key={row.noticeId}><article className="sp-card">
            <p><strong>{row.templateKey}</strong> v{row.templateVersion} · {row.deliveryState} · <When value={row.createdAt} /></p>
            <p className="sp-meta">{row.attempts.length === 0 ? "No delivery attempt yet." : row.attempts.map(a => `Attempt ${a.attemptNo}: ${a.state} (${a.reasonCode})`).join(" · ")}</p>
          </article></li>)}</ul>}
        </SectionBlock>
        <SectionBlock id="sp-remedy" title="Remedy record" lead="The remedy decision recorded for this case, if any. Reading it is recorded as an audit read." loadLabel="Load remedy record" section={sections.remedy}>
          {remedy => <>
            <Dl rows={[["Terms in force", remedy.termsInForce ? "Yes" : "No"], ["Case state", STAFF_STATE_LABEL[remedy.caseState]], ["Case revision", String(remedy.caseRevision)]]} />
            {remedy.decision ? <Dl rows={[["Decision", remedy.decision.remedyDecisionId], ["Kind", remedy.decision.remedyKind], ["Status", remedy.decision.status], ["Credit units", dash(remedy.decision.creditUnits)],
              ["Refund", remedy.decision.refundMinorUnits === null ? "None" : `${remedy.decision.refundMinorUnits} minor units ${remedy.decision.refundCurrency ?? ""}`.trim()], ["Policy version", remedy.decision.policyVersion],
              ["Terms version", remedy.decision.termsVersion], ["Authorized", <When value={remedy.decision.authorizedAt} key="a" />]]} /> : <p data-sp-state="empty">No remedy decision is recorded.</p>}
            {remedy.dryRuns.length > 0 ? <ul className="sp-list" role="list" aria-label="Dry runs">{remedy.dryRuns.map(run => <li key={run.dryRunId}><p>{run.intendedEffect} <span className="sp-meta">· <When value={run.recordedAt} /></span></p></li>)}</ul> : null}
          </>}
        </SectionBlock>
        {item.kind === "provider_unknown" || item.state === "reconciling" ? <>
          <SectionBlock id="sp-reconciliation" title="Reconciliation" lead="How a held provider result is being resolved. Reading it is recorded as an audit read." loadLabel="Load reconciliation" section={sections.reconciliation}>
            {view => <>
              <Dl rows={[["Operation", view.operationId], ["State", STAFF_STATE_LABEL[view.state]], ["Revision", String(view.revision)]]} />
              <h4 className="sp-h3">Proposals</h4>
              {view.proposals.length === 0 ? <p data-sp-state="empty">No outcome has been proposed.</p> : <ul className="sp-list" role="list">{view.proposals.map(proposal => <li key={proposal.proposalId}><article className="sp-card">
                <p><strong>{proposal.outcome}</strong> · {proposal.subjectKind} {proposal.subjectId} · <When value={proposal.createdAt} /></p>
                <p className="sp-meta">Evidence {proposal.evidenceKind} · {proposal.evidenceRef}</p></article></li>)}</ul>}
              {view.decision ? <p data-sp-decision>Decision recorded: <strong>{view.decision.outcome}</strong> · <When value={view.decision.createdAt} /></p> : <p>No decision is recorded.</p>}
              {view.escalation ? <p data-sp-escalation>Escalated: {view.escalation.reasonCode} · <When value={view.escalation.createdAt} /></p> : null}
            </>}
          </SectionBlock>
          {forms && item.state === "reconciling" ? <CommandPanel id="sp-escalate" title="Escalate" lead="Record that a person must look. This changes no state and moves nothing: the hold stays held." fields={[{ name: "reason", label: "Reason code", kind: "text", hint: "Lower-case words and underscores, for example needs_human." }]} form={forms.escalate} send="Escalate case" doneText="The escalation was recorded." /> : null}
        </> : null}
        {item.kind === "quarantine_review" ? <section className="sp-note" aria-labelledby="sp-quarantine-h" data-sp-section="quarantine"><h3 className="sp-h2" id="sp-quarantine-h">Quarantine</h3>
          <p>This case is a held upload. Deciding it needs a fresh sign-in check.</p></section> : null}
        <section className="sp-note" aria-labelledby="sp-later-h" data-sp-section="decisions"><h3 className="sp-h2" id="sp-later-h">Decisions not available here</h3>
          <p>Authorizing a remedy, recording a dry run, proposing or approving a reconciliation outcome and deciding a quarantine each need a fresh sign-in check. That check is not available yet, so these have no controls on this screen.</p></section>
      </> : null}
    </> : null}
  </Frame>;
}
