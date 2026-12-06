"use client";
// M8a SA11: the client container of the customer support screens. It owns the requests (through support-client.ts, the one file that may call fetch) and the
// screen state, and hands both to the presentational screens. Each page reads at most one list or one case; nothing here decides a case state, and the only
// write is the customer's own message on an open case. A message keeps its Idempotency-Key until its text changes, so a retry after a lost answer is answered
// from the server's stored result and never adds the message twice.
import { useCallback, useEffect, useRef, useState } from "react";

import { CaseDetailScreen, CaseListScreen, NoticesScreen, type ReplyForm } from "./support-screens";
import { listCases, listNotices, newKey, readCase as fetchCase, sendMessage } from "./support-client";
import { caseState, isCaseId, listState, messageReady, problemFor, readCasePage, readNoticePage, type CaseItem, type NoticeItem, type Page, type Problem, type ScreenState } from "./support-model";

type Answer = Awaited<ReturnType<typeof listCases>>;

/** A paged list: the first page replaces, "more" appends. A failed "more" keeps what is already shown and reports it, so nothing a customer has read disappears. */
function usePagedList<T>(load: (after: string | null) => Promise<Answer>, read: (body: unknown) => Page<T> | null) {
  const [state, setState] = useState<ScreenState<Page<T>>>({ status: "loading" });
  const [busy, setBusy] = useState(false);
  const [focusIndex, setFocusIndex] = useState<number | undefined>(undefined);
  const [moreProblem, setMoreProblem] = useState<Problem | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const loadRef = useRef(load), readRef = useRef(read), generation = useRef(0);
  loadRef.current = load; readRef.current = read;
  /** The first page. A newer call (a retry) or an unmount makes an older answer stale, and a stale answer is dropped. */
  const first = useCallback(() => {
    const mine = ++generation.current;
    setState({ status: "loading" }); setFocusIndex(undefined); setMoreProblem(null); setBusy(false);
    void loadRef.current(null).then(answer => { if (generation.current === mine) setState(listState(answer, readRef.current)); });
  }, []);
  useEffect(() => { first(); return () => { generation.current += 1; }; }, [first]);
  useEffect(() => {
    if (focusIndex === undefined) return;
    document.querySelector<HTMLElement>("[data-sp-focus]")?.focus(); // the item keeps its tabindex until the next load, or focus would drop to the page
  }, [focusIndex]);
  /** "Try again" is gone once it is pressed, so focus goes to the page heading, which stays. */
  const retry = useCallback(() => { first(); titleRef.current?.focus(); }, [first]);
  const more = useCallback(() => {
    if (state.status !== "ready" || state.data.next === null || busy) return;
    const previous = state.data, mine = generation.current;
    setBusy(true); setMoreProblem(null);
    void loadRef.current(previous.next).then(answer => {
      if (generation.current !== mine) return; // a retry or an unmount came first
      const next = listState(answer, readRef.current);
      if (next.status === "ready") { setState({ status: "ready", data: { items: [...previous.items, ...next.data.items], next: next.data.next } }); setFocusIndex(previous.items.length); }
      else if (next.status === "empty") { setState({ status: "ready", data: { items: previous.items, next: null } }); titleRef.current?.focus(); } // the button is gone: focus the heading
      else if (next.status === "problem") setMoreProblem(next.problem); // what is already shown stays, and the failure is said
      setBusy(false);
    });
  }, [state, busy]);
  return { state, busy, retry, more, focusIndex, moreProblem, titleRef };
}

export function CaseListApp() {
  const list = usePagedList<CaseItem>(after => listCases(after), readCasePage);
  return <CaseListScreen state={list.state} actions={{ onRetry: list.retry, onMore: list.more, moreBusy: list.busy, focusIndex: list.focusIndex, moreProblem: list.moreProblem }} titleRef={list.titleRef} />;
}

export function NoticesApp({ caseId }: Readonly<{ caseId?: string | undefined }>) {
  const scoped = caseId !== undefined && isCaseId(caseId) ? caseId : null;
  const list = usePagedList<NoticeItem>(after => listNotices({ after, caseId: scoped }), readNoticePage);
  return <NoticesScreen state={list.state} caseId={scoped ?? undefined} actions={{ onRetry: list.retry, onMore: list.more, moreBusy: list.busy, focusIndex: list.focusIndex, moreProblem: list.moreProblem }} titleRef={list.titleRef} />;
}

export function CaseDetailApp({ caseId }: Readonly<{ caseId: string }>) {
  const [state, setState] = useState<ScreenState<CaseItem>>({ status: "loading" });
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [sent, setSent] = useState(false);
  const key = useRef<string | null>(null);
  const inFlight = useRef(false);

  const generation = useRef(0);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const load = useCallback(() => {
    const mine = ++generation.current;
    setState({ status: "loading" });
    void fetchCase(caseId).then(answer => { if (generation.current === mine) setState(caseState(answer)); });
  }, [caseId]);
  useEffect(() => { load(); return () => { generation.current += 1; }; }, [load]);

  const onChange = useCallback((value: string) => { setText(value); key.current = null; setProblem(null); setSent(false); }, []);
  const onSend = useCallback(() => {
    if (inFlight.current || !messageReady(text)) return;
    let sendKey: string;
    try { sendKey = key.current ??= newKey(); } catch { setProblem({ kind: "send_unconfirmed", retryable: true }); return; } // no secure context, so nothing was sent
    inFlight.current = true;
    setBusy(true); setProblem(null); setSent(false);
    void sendMessage(caseId, text, sendKey).then(async answer => {
      if (answer !== null && answer.status >= 200 && answer.status < 300) {
        setText(""); key.current = null; setSent(true);
        const fresh = caseState(await fetchCase(caseId));
        if (fresh.status === "ready") setState(fresh);
      } else {
        // No answer or a server fault: the message may have been stored, so say that, never "nothing was changed". The same key makes the retry safe.
        const found = answer === null ? null : problemFor(answer.status, answer.body);
        setProblem(found === null || found.kind === "unavailable" ? { kind: "send_unconfirmed", retryable: true } : found);
      }
      inFlight.current = false;
      setBusy(false);
    });
  }, [caseId, text]);

  const reply: ReplyForm = { value: text, onChange, onSend, busy, problem, sent };
  return <CaseDetailScreen state={state} reply={reply} actions={{ onRetry: () => { load(); titleRef.current?.focus(); } }} titleRef={titleRef} />;
}
