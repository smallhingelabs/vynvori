"use client";
// M8a SA11 (staff): the client container of the staff support screens. It owns the requests (through support-client.ts, the one file that may call fetch) and the
// screen state, and hands both to the presentational screens. The case and its timeline load with the page; evidence, notices, the remedy record and the
// reconciliation each load only when staff ask (each read is an audit row). The only writes are the four commands that need no fresh sign-in check, each carrying the
// revision staff were looking at and an Idempotency-Key that is kept until what was entered changes, so a retry after a lost answer is never applied twice. An answer
// after an unmount or after a newer load is dropped. A conflict reloads the case.
import { useCallback, useEffect, useRef, useState } from "react";
import { newKey, staffAssign, staffCase, staffEscalate, staffInbox, staffNote, staffNotices, staffReconciliation, staffRemedy, staffTransition } from "./support-client";
import {
  commandOutcome, isCaseId, noteReady, profileIdReady, readCaseDetail, readEscalation, readInbox, readNotices, readReconciliation, readRemedy, readState, readCommand, reasonReady,
  TRANSITION_TARGETS, type CaseDetail, type InboxRow, type Page, type StaffProblem, type StaffScreen,
} from "./staff-model";
import { StaffCaseScreen, StaffInboxScreen, type CaseForms, type CaseSections, type CommandForm, type Section } from "./staff-screens";

type Answer = Awaited<ReturnType<typeof staffInbox>>;

export function StaffInboxApp() {
  const [state, setState] = useState<StaffScreen<Page<InboxRow>>>({ status: "loading" });
  const [filter, setFilter] = useState(""), [applied, setApplied] = useState("");
  const [busy, setBusy] = useState(false), [focusIndex, setFocusIndex] = useState<number | undefined>(undefined), [moreProblem, setMoreProblem] = useState<StaffProblem | null>(null);
  const generation = useRef(0), titleRef = useRef<HTMLHeadingElement>(null);
  const first = useCallback(() => {
    const mine = ++generation.current;
    setState({ status: "loading" }); setFocusIndex(undefined); setMoreProblem(null); setBusy(false);
    void staffInbox({ state: applied || null }).then(answer => { if (generation.current === mine) setState(readState(answer, readInbox, page => page.items.length === 0)); });
  }, [applied]);
  useEffect(() => { first(); return () => { generation.current += 1; }; }, [first]);
  useEffect(() => { if (focusIndex !== undefined) document.querySelector<HTMLElement>("[data-sp-focus]")?.focus(); }, [focusIndex]);
  const more = useCallback(() => {
    if (state.status !== "ready" || state.data.next === null || busy) return;
    const previous = state.data, mine = generation.current;
    setBusy(true); setMoreProblem(null);
    void staffInbox({ state: applied || null, after: previous.next }).then((answer: Answer) => {
      if (generation.current !== mine) return;
      const next = readState(answer, readInbox, page => page.items.length === 0);
      if (next.status === "ready") { setState({ status: "ready", data: { items: [...previous.items, ...next.data.items], next: next.data.next } }); setFocusIndex(previous.items.length); }
      else if (next.status === "empty") { setState({ status: "ready", data: { items: previous.items, next: null } }); titleRef.current?.focus(); }
      else if (next.status === "problem") setMoreProblem(next.problem);
      setBusy(false);
    });
  }, [state, busy, applied]);
  const retry = useCallback(() => { first(); titleRef.current?.focus(); }, [first]);
  return <StaffInboxScreen state={state} titleRef={titleRef} filter={{ value: filter, onChange: setFilter, onApply: () => setApplied(filter) }}
    actions={{ onRetry: retry, onMore: more, moreBusy: busy, focusIndex, moreProblem }} />;
}

type SectionHook<T> = Section<T> & Readonly<{ refresh: () => void }>;
/** A lazy section. `headingId` takes focus when the pressed button goes away, `refresh` re-reads a section that was already loaded (after a command), without blanking it. */
function useSection<T>(headingId: string, load: () => Promise<Answer>, read: (body: unknown) => T | null, isEmpty: (data: T) => boolean): SectionHook<T> {
  const [state, setState] = useState<StaffScreen<T>>({ status: "idle" });
  const generation = useRef(0), loadRef = useRef(load), readRef = useRef(read), emptyRef = useRef(isEmpty), statusRef = useRef(state.status);
  loadRef.current = load; readRef.current = read; emptyRef.current = isEmpty; statusRef.current = state.status;
  const run = useCallback((quiet: boolean) => {
    const mine = ++generation.current;
    if (!quiet) setState({ status: "loading" });
    void loadRef.current().then(answer => {
      if (generation.current !== mine) return;
      const next = readState(answer, readRef.current, emptyRef.current);
      if (quiet && next.status === "problem") return; // keep what is shown if a quiet re-read fails
      setState(next);
    });
  }, []);
  const onLoad = useCallback(() => { run(false); document.getElementById(headingId)?.focus(); }, [run, headingId]); // the pressed button is gone: focus its heading
  const refresh = useCallback(() => { if (statusRef.current !== "idle") run(true); }, [run]);
  useEffect(() => () => { generation.current += 1; }, []);
  return { state, onLoad, refresh };
}

type Values = Readonly<Record<string, string>>;
/**
 * One command. `ready` gates the button, `run` sends with the key and the revision, `read` says whether a 2xx answer is the expected shape, `after` runs on success or conflict.
 * What was sent is remembered as {key, the exact values, the revision at the first send}: a retry of the SAME values after a lost answer reuses all three, so it is the same command
 * and is never applied twice; any other values are a new command with a new key and the revision on screen now. The key is dropped on every definite answer (applied or refused).
 * `gate` is shared by every command of the case, so two commands are never in flight together with the same revision.
 */
function useCommand(options: Readonly<{ gate: { current: boolean }; ready: (values: Values) => boolean; revision: () => number; run: (values: Values, key: string, revision: number) => Promise<Answer>; read: (body: unknown) => boolean; after: (kind: "ok" | "conflict") => void; initial?: Values }>): CommandForm {
  const [values, setValues] = useState<Values>(options.initial ?? {});
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<StaffProblem | null>(null), [done, setDone] = useState(false);
  const sent = useRef<{ key: string; fingerprint: string; revision: number } | null>(null), live = useRef(true), optionsRef = useRef(options);
  optionsRef.current = options;
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const onChange = useCallback((name: string, value: string) => { setValues(previous => ({ ...previous, [name]: value })); setProblem(null); setDone(false); }, []);
  const onSend = useCallback(() => {
    const current = optionsRef.current;
    if (current.gate.current || !current.ready(values)) return;
    const fingerprint = JSON.stringify(values);
    let command = sent.current;
    if (command === null || command.fingerprint !== fingerprint) {
      try { command = { key: newKey(), fingerprint, revision: current.revision() }; } catch { setProblem({ kind: "send_unconfirmed", retryable: true }); return; } // no secure context: nothing was sent
      sent.current = command;
    }
    current.gate.current = true;
    setBusy(true); setProblem(null); setDone(false);
    void current.run(values, command.key, command.revision).then(answer => {
      const outcome = commandOutcome(answer, body => optionsRef.current.read(body));
      current.gate.current = false;
      if (!live.current) return;
      setBusy(false);
      if (outcome.ok) { sent.current = null; setValues(optionsRef.current.initial ?? {}); setDone(true); optionsRef.current.after("ok"); }
      else {
        if (outcome.problem.kind !== "send_unconfirmed") sent.current = null; // a definite answer: the next send is a new command
        setProblem(outcome.problem);
        if (outcome.problem.kind === "conflict") optionsRef.current.after("conflict");
      }
    });
  }, [values]);
  return { values, onChange, onSend, ready: options.ready(values), busy, problem, done };
}

export function StaffCaseApp({ caseId }: Readonly<{ caseId: string }>) {
  const valid = isCaseId(caseId);
  const [state, setState] = useState<StaffScreen<CaseDetail>>({ status: "loading" });
  const generation = useRef(0), titleRef = useRef<HTMLHeadingElement>(null), detail = useRef<CaseDetail | null>(null);
  detail.current = state.status === "ready" ? state.data : null;
  /** `quiet` re-reads without blanking the screen: after a command the page stays where it is and only its numbers change. */
  const load = useCallback((quiet: boolean) => {
    const mine = ++generation.current;
    if (!quiet) setState({ status: "loading" });
    void staffCase(caseId).then(answer => {
      if (generation.current !== mine) return;
      const next = readState(answer, readCaseDetail);
      if (quiet && next.status !== "ready") return; // keep what is shown if a quiet re-read fails
      setState(next);
    });
  }, [caseId]);
  useEffect(() => { load(false); return () => { generation.current += 1; }; }, [load]);

  const revision = () => detail.current?.case.revision ?? 0;
  const gate = useRef(false), refreshers = useRef<readonly (() => void)[]>([]);
  /** After a command the case is read again, and so is every section that was already loaded, so nothing on the page contradicts the new revision. */
  const after = useCallback((kind: "ok" | "conflict") => { load(true); if (kind === "ok") for (const refresh of refreshers.current) refresh(); }, [load]);
  const common = { gate, revision, after } as const;
  const assign = useCommand({ ...common, ready: values => profileIdReady(values.assignee ?? ""), run: (values, key, at) => staffAssign(caseId, (values.assignee ?? "").trim().toLowerCase(), at, key), read: body => readCommand(body) !== null });
  const transition = useCommand({
    ...common, initial: { toState: "" }, ready: values => TRANSITION_TARGETS.some(state => state === values.toState) && reasonReady(values.reason ?? ""),
    run: (values, key, at) => staffTransition(caseId, values.toState ?? "", (values.reason ?? "").trim(), at, key), read: body => readCommand(body) !== null,
  });
  const note = useCommand({ ...common, ready: values => noteReady(values.body ?? ""), run: (values, key) => staffNote(caseId, values.body ?? "", key), read: body => readCommand(body) !== null });
  const escalate = useCommand({ ...common, ready: values => reasonReady(values.reason ?? ""), run: (values, key, at) => staffEscalate(caseId, (values.reason ?? "").trim(), at, key), read: body => readEscalation(body) });
  const forms: CaseForms = { assign, transition, note, escalate };

  const evidence = useSection("sp-evidence-h", () => staffCase(caseId, true), body => readCaseDetail(body)?.evidence ?? null, rows => rows.length === 0);
  const notices = useSection("sp-notices-h", () => staffNotices(caseId), readNotices, rows => rows.length === 0);
  const remedy = useSection("sp-remedy-h", () => staffRemedy(caseId), readRemedy, () => false);
  const reconciliation = useSection("sp-reconciliation-h", () => staffReconciliation(caseId), readReconciliation, () => false);
  refreshers.current = [evidence.refresh, notices.refresh, remedy.refresh, reconciliation.refresh];
  const sections: CaseSections = { evidence, notices, remedy, reconciliation };
  const retry = useCallback(() => { load(false); titleRef.current?.focus(); }, [load]);
  if (!valid) return <StaffCaseScreen state={{ status: "problem", problem: { kind: "not_found", retryable: false } }} />;
  return <StaffCaseScreen state={state} forms={forms} sections={sections} actions={{ onRetry: retry }} titleRef={titleRef} />;
}
