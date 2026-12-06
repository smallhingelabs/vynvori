"use client";
/** @jsxRuntime automatic */
/** @jsxImportSource react */
// M6a SM8: the simulation controls and the only client script of the mock Studio (ADR-0026 D2 to D6; plan section 7, SM8).
//
// The screens of SM4 to SM7 are server-rendered and hold no script: an action is a button with `data-st-action`, and the entry screens hold
// unwired fields. This file attaches ONE delegated click handler to the page and turns each action into the SM3 requests, then asks the router to
// render the server's answer again. It adds no state of its own beyond the idempotency keys and the busy flag: every screen, receipt and operation
// id on the page is the server's, so a reload shows the same page and starts nothing.
//
// Network rule (security-smoke allowlist entry for this file, granted by Root for SM8): the single `fetch` call below goes only to the same-origin
// /api/v1/studio/* routes through `endpoint()`, which refuses any other path, host or scheme. tests/studio-wire.test.ts fails if this file names
// another origin or path, a second fetch call, or another transport.
//
// The simulation controls in the frame: "Advance simulation" (the mock-only `advance` route, one named operation one step, never a timer), the
// read-only views of this project, and "Ask for the final quote" (the one control a screen of SM4 to SM7 does not carry). Nothing here shows money.
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import type { StudioActionContext } from "./registry";

const API = "/api/v1/studio";
const CSRF_HEADER = "x-vynvori-studio-mock-csrf";

/** The only way a request URL is made: a path under /api/v1/studio/, no scheme, no host, no dot segment (also percent-encoded: any "%" is refused), no query. */
export function endpoint(path: string): string {
  if (!path.startsWith("/") || path.includes("//") || path.includes("..") || path.includes("?") || path.includes("#") || path.includes("\\") || path.includes("%")) throw new Error("Invalid studio path");
  return `${API}${path}`;
}

// ---------- what an action becomes (pure, tested without a browser) ----------

/** One request of a plan. `revision` adds the revision the page was shown; `promo-quote` reads the quote the engine stored and authorizes it. */
export type Step =
  | Readonly<{ kind: "session"; action: "sign_in" | "start"; scenarioId?: string | null }>
  | Readonly<{ kind: "post"; path: string; body: Readonly<Record<string, unknown>>; revision: boolean; subject: string }>
  | Readonly<{ kind: "promo-quote"; consent: string }>
  | Readonly<{ kind: "refresh" }>;

/** The fields a plan may read from the page. The DOM implements it; a test passes a plain object. */
export interface FieldReader {
  /** The value of a `data-st-field` text control, or "" when the page has none. */
  text(field: string): string;
  /** True when the `data-st-field` checkbox exists and is checked. */
  checked(field: string): boolean;
  /** The chosen value of the `data-st-field` radio group, or null. */
  chosen(field: string): string | null;
}

export type Plan = Readonly<{ ok: true; steps: readonly Step[]; done: string }> | Readonly<{ ok: false; message: string; focus?: string }>;
const refuse = (message: string, focus?: string): Plan => ({ ok: false, message, ...(focus === undefined ? {} : { focus }) });
const linesOf = (text: string): string[] => text.split("\n").map(line => line.trim()).filter(line => line.length > 0);

/** Which kind of case a support request opens on each screen. The request never names money, a refund or a credit. */
const SUPPORT_KIND: Readonly<Record<string, "quality_issue" | "financial_reconciliation" | "lost_capability" | "partial_bundle">> = Object.freeze({
  "ST-04": "lost_capability", "ST-05": "lost_capability", "ST-06": "lost_capability", "ST-07": "financial_reconciliation", "ST-08": "lost_capability",
  "ST-09": "partial_bundle", "ST-10": "partial_bundle", "ST-11": "partial_bundle", "ST-12": "financial_reconciliation", "ST-13": "financial_reconciliation",
  "ST-14": "financial_reconciliation", "ST-15": "lost_capability", "ST-16": "financial_reconciliation", "ST-17": "quality_issue",
});

/** Actions whose result is a different read-only view of the page, not a command. */
export const viewTargetFor = (action: string, ctx: StudioActionContext): string | null => (action === "view_partial" ? `/studio/projects/${ctx.projectId}?view=concepts` : null);

/**
 * Where a click on a view tab goes through the router instead of a document load. The tab stays a real link (its `href` works without script, on a
 * middle click and on a copied address); this only decides whether the page may soft-navigate to it. A modified or non-primary click, a link that opens
 * elsewhere, and any address that is not a read-only view of this project's own pages are left to the browser.
 */
export type ClickLike = Readonly<{ button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; defaultPrevented: boolean }>;
export function softViewTarget(href: string | null, opensElsewhere: boolean, click: ClickLike, ctx: StudioActionContext): string | null {
  if (href === null || opensElsewhere || click.defaultPrevented || click.button !== 0 || click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return null;
  const own = `/studio/projects/${ctx.projectId}`;
  return ctx.views.some(view => view.href === href) && (href === own || href.startsWith(`${own}?view=`) || href === `${own}/history`) ? href : null;
}

/** Turn one safe action on one screen into the requests it makes. `subject` is the control's `data-st-subject` (a version id). */
export function planFor(action: string, ctx: StudioActionContext, fields: FieldReader, subject: string | null): Plan {
  const project = `/projects/${ctx.projectId}`;
  const post = (path: string, body: Readonly<Record<string, unknown>>, revision: boolean, key: string): Step => ({ kind: "post", path: `${project}${path}`, body, revision, subject: key });
  switch (action) {
    case "resume": {
      if (ctx.screenId === "ST-03") {
        if (ctx.briefRevision === null) return refuse("This brief has no revision to plan from.");
        const steps: Step[] = [];
        if (!ctx.claimed) steps.push({ kind: "session", action: "sign_in" });
        steps.push(post("/director-plans", { briefRevision: ctx.briefRevision }, true, "director"));
        return { ok: true, steps, done: "Planning started. It moves only when you use Advance simulation." };
      }
      return { ok: true, steps: [{ kind: "refresh" }], done: "Showing the current state." };
    }
    case "approve_plan":
      return ctx.approval === null ? refuse("This plan has nothing to approve.") : { ok: true, steps: [post("/plan-approval", { approval: ctx.approval }, true, "approve")], done: "Plan approved. Nothing was charged." };
    case "inspect_quote": {
      if (ctx.screenId === "ST-05") return { ok: true, steps: [{ kind: "refresh" }], done: "Showing the current state." };
      if (ctx.bundle === null) return refuse("Approve a plan first.");
      return { ok: true, steps: [post("/bundles/quote", { approvedPlanVersionId: ctx.bundle.approvedPlanVersionId, directionIds: ctx.bundle.directionIds }, true, "bundle-quote")], done: "The package quote is shown." };
    }
    case "authorize_promo": {
      const direction = fields.chosen("promo-direction");
      if (direction === null) return refuse("Choose the direction for your one preview first.", "promo-direction");
      return { ok: true, steps: [post("/promo/quote", { directionId: direction }, true, `promo-quote:${direction}`), { kind: "promo-quote", consent: "consent-promo-sample" }], done: "The free preview was claimed. It moves only when you use Advance simulation." };
    }
    case "authorize_bundle": {
      if (!fields.checked("consent")) return refuse("Confirm the consent box before you authorize.", "consent");
      if (ctx.quoteId === null) return refuse("There is no quote to authorize.");
      return { ok: true, steps: [post("/bundles/authorize", { quoteId: ctx.quoteId, consentId: "consent-bundle-sample" }, true, "bundle-authorize")], done: "The package was authorized. Concepts move only when you use Advance simulation." };
    }
    case "select_concept":
      return subject === null ? refuse("This concept has no saved version to select.") : { ok: true, steps: [post(`/versions/${subject}/select`, {}, true, `select:${subject}`)], done: "Concept selected." };
    case "authorize_refinement": case "skip_refinement": case "restore_refinement": {
      if (ctx.slot === null) return refuse("Open a refinement screen first.");
      const verb = action === "authorize_refinement" ? "authorize" : action === "skip_refinement" ? "skip" : "restore", path = `/refinements/${ctx.slot}/${verb}`;
      if (verb !== "authorize") return { ok: true, steps: [post(path, {}, true, `refinement-${verb}`)], done: verb === "skip" ? "Refinement skipped. You can restore it." : "Refinement restored." };
      const change = fields.text("change").trim();
      if (change.length === 0) return refuse("Describe what should change first.", "change");
      if (ctx.sourceVersionId === null) return refuse("This refinement has no source version.");
      const typography = fields.text("exact-typography").trim();
      const intent = { sourceVersionId: ctx.sourceVersionId, change, keep: linesOf(fields.text("keep")), exactTypography: typography.length > 0 ? typography : null, constraints: linesOf(fields.text("constraints")) };
      return { ok: true, steps: [post(path, { intent, consentId: "consent-refine-sample" }, true, "refinement-authorize")], done: "The refinement started. It moves only when you use Advance simulation." };
    }
    case "inspect_final_quote": {
      if (ctx.finalSourceVersionId === null) return refuse("There is no version to quote a final for.");
      return { ok: true, steps: [post("/finals/quote", { sourceVersionId: ctx.finalSourceVersionId, tier: "standard" }, true, "final-quote")], done: "The final quote is shown." };
    }
    case "authorize_final": {
      if (!fields.checked("consent")) return refuse("Confirm the consent box before you authorize.", "consent");
      if (ctx.quoteId === null) return refuse("There is no final quote to authorize.");
      return { ok: true, steps: [post("/finals/authorize", { quoteId: ctx.quoteId, consentId: "consent-final-sample" }, true, "final-authorize")], done: "The final was authorized. It moves only when you use Advance simulation." };
    }
    case "use_version": {
      const version = subject ?? ctx.useVersionId;
      return version === null ? refuse("There is no saved version to use.") : { ok: true, steps: [post(`/versions/${version}/use`, {}, true, `use:${version}`)], done: "That version is now the one in use. No money moved." };
    }
    case "report_quality": {
      const description = fields.text("quality-description").trim();
      return { ok: true, steps: [post("/cases", { caseKind: "quality_issue", versionId: ctx.reportVersionId, description: description.length > 0 ? description : "Quality problem reported from the simulation." }, false, `report:${ctx.reportVersionId ?? "none"}`)], done: "Your report was recorded as a support case. No refund or credit was decided." };
    }
    case "open_support":
      return { ok: true, steps: [post("/cases", { caseKind: SUPPORT_KIND[ctx.screenId] ?? "lost_capability", versionId: null, description: `Support requested from ${ctx.screenId} in the simulation.` }, false, `support:${ctx.screenId}`)], done: "A support case was opened. No refund or credit was decided." };
    case "save_version": case "request_quoted_revision":
      return refuse("This control is not part of the simulation. Nothing was saved or requested.");
    default:
      return refuse("This control is not available in the simulation.");
  }
}

/** The brief a Guide Me or Create Freely page holds, from its own named fields. A message and the field to focus when a required one is empty. */
export type BriefReader = Readonly<{ value(name: string): string; many(name: string): string[]; checked(name: string): boolean }>;
export function briefFromFields(mode: "guided" | "free", read: BriefReader): Readonly<{ ok: true; brief: Record<string, unknown> }> | Readonly<{ ok: false; message: string; focus: string }> {
  const text = (name: string) => read.value(name).trim(), optional = (name: string) => (text(name).length > 0 ? text(name) : null);
  const exactText = linesOf(read.value("exactText")), restrictions = linesOf(read.value("restrictions")), rightsAcknowledged = read.checked("rightsAcknowledged");
  if (mode === "free") {
    if (text("prompt").length === 0) return { ok: false, message: "Write your idea first.", focus: "prompt" };
    return { ok: true, brief: { entryMode: "free", prompt: text("prompt"), exactText, referenceNote: optional("referenceNote"), restrictions, rightsAcknowledged } };
  }
  if (text("niche").length === 0) return { ok: false, message: "Fill in what it is for first.", focus: "niche" };
  const aesthetic = read.many("aesthetic")[0];
  if (aesthetic === undefined || aesthetic.length === 0) return { ok: false, message: "Choose an aesthetic first.", focus: "aesthetic" };
  if (text("motif").length === 0) return { ok: false, message: "Fill in the main shape or subject first.", focus: "motif" };
  return { ok: true, brief: { entryMode: "guided", niche: text("niche"), aesthetic, palette: read.many("palette"), motif: text("motif"), exactText, referenceMood: optional("referenceMood"), restrictions, rightsAcknowledged } };
}

// ---------- requests ----------

let csrfToken: string | null = null;
/**
 * Idempotency keys carry no randomness (the screens folder is deterministic): a key is a digest of the request it belongs to plus an attempt number.
 * Pressing the same control twice sends the same key and body, so the server replays; a different body gets a different key; a refused attempt moves
 * the number on, so the next press is a new attempt. Two tabs sending the same request send the same key, which the server also answers as a replay.
 */
const attempts = new Map<string, number>();
export function digestOf(text: string): string {
  let a = 0x811c9dc5, b = 0x01000193 ^ text.length;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193) >>> 0; b = Math.imul(b + code + index, 0x85ebca6b) >>> 0; b = (b ^ (b >>> 13)) >>> 0;
  }
  return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}
export const keyFor = (slot: string, body: unknown): string => `sm8-${digestOf(`${slot}\u0000${JSON.stringify(body)}`)}-${attempts.get(slot) ?? 0}`;
const refused = (slot: string): void => { attempts.set(slot, (attempts.get(slot) ?? 0) + 1); };

type Reply = Readonly<{ status: number; json: Readonly<Record<string, unknown>> }>;

/** The one network call of this file. Same origin, a path under /api/v1/studio, `no-store`, the mock's own CSRF header on a mutation. */
async function call(method: "GET" | "POST", path: string, body: unknown, key: string | null): Promise<Reply> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (method === "POST") {
    if (csrfToken === null) csrfToken = String((await call("GET", "/config", undefined, null)).json.csrfToken ?? "");
    headers[CSRF_HEADER] = csrfToken; headers["content-type"] = "application/json";
    if (key !== null) headers["idempotency-key"] = key;
  }
  const response = await fetch(endpoint(path), { method, headers, credentials: "same-origin", cache: "no-store", ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}) });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, json };
}

const errorText = (reply: Reply): string => {
  const error = reply.json.error as { code?: unknown; message?: unknown } | undefined;
  return typeof error?.message === "string" ? `${error.message}${typeof error.code === "string" ? ` (${error.code})` : ""}` : `The simulation answered ${reply.status}.`;
};

// ---------- the page ----------

const dom: FieldReader = {
  text: field => (document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-st-field="${field}"]`)?.value ?? ""),
  checked: field => document.querySelector<HTMLInputElement>(`input[data-st-field="${field}"]`)?.checked === true,
  chosen: field => document.querySelector<HTMLInputElement>(`input[data-st-field="${field}"]:checked`)?.value ?? null,
};

const namedRead: BriefReader = {
  value: name => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)?.value ?? "",
  many: name => [...document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]:checked`)].map(input => input.value),
  checked: name => document.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.checked === true,
};

function focusField(name: string): void {
  document.querySelector<HTMLElement>(`[data-st-field="${name}"], [name="${name}"]`)?.focus();
}

/** After the server's new screen arrives: when the screen changed, move focus to its heading (the user's own action caused it). */
function focusHeading(): void {
  const heading = document.querySelector<HTMLElement>("[data-st-screen] h1, [data-st-screen] h2");
  if (heading === null) return;
  if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
  heading.focus();
}

export type SimControlsProps =
  | Readonly<{ mode: "start"; scenarios: readonly Readonly<{ id: string; title: string }>[] }>
  | Readonly<{ mode: "entry" }>
  | Readonly<{ mode: "project"; context: StudioActionContext }>;

export function SimControls(props: SimControlsProps) {
  const router = useRouter();
  // `working` covers a request in flight; `refreshing` covers the router's refresh or push until the new page has arrived (a transition), so a control
  // is not live while the page under it is being replaced. `gate` closes the gap before React has rendered either: two clicks in one task send one request.
  const [working, setBusy] = useState(false), [refreshing, startRefresh] = useTransition(), gate = useRef(false);
  const busy = working || refreshing;
  const [status, setStatus] = useState(""), [problem, setProblem] = useState("");
  const [scenario, setScenario] = useState(""), [ready, setReady] = useState(false);
  const context = props.mode === "project" ? props.context : null;
  const latest = useRef({ context, busy });
  latest.current = { context, busy };
  const shown = useRef<string | null>(context?.screenId ?? null), pending = useRef(false);

  // After a refresh that changed the screen, the heading takes focus once. A refresh that kept the screen leaves focus where it was.
  useEffect(() => {
    if (context === null) return;
    if (pending.current && shown.current !== context.screenId) focusHeading();
    pending.current = false; shown.current = context.screenId;
  }, [context]);

  async function runPlan(plan: Plan): Promise<void> {
    if (!plan.ok) { setProblem(plan.message); setStatus(""); if (plan.focus) focusField(plan.focus); return; }
    const ctx = latest.current.context;
    let revision = ctx?.revision ?? 0;
    if (gate.current) return; gate.current = true; setBusy(true); setProblem(""); setStatus("Working…");
    try {
      for (const step of plan.steps) {
        if (step.kind === "refresh") continue;
        if (step.kind === "session") {
          const reply = await call("POST", "/config/session", { action: step.action, ...(step.action === "start" ? { scenarioId: step.scenarioId ?? null } : {}) }, null);
          if (reply.status !== 200) { setProblem(errorText(reply)); setStatus(""); return; }
          continue;
        }
        let path: string, body: Record<string, unknown>, slot: string;
        if (step.kind === "promo-quote") {
          const offers = await call("GET", `/projects/${ctx?.projectId}/offers`, undefined, null);
          const quote = offers.json.promoQuote as { quoteId?: unknown } | null | undefined;
          if (offers.status !== 200 || typeof quote?.quoteId !== "string") { setProblem("The preview quote could not be read. Nothing was claimed."); setStatus(""); return; }
          path = `/projects/${ctx?.projectId}/promo/authorize`; body = { expectedRevision: revision, quoteId: quote.quoteId, consentId: step.consent }; slot = `${ctx?.projectId}|${revision}|promo-authorize`;
        } else {
          path = step.path; body = step.revision ? { expectedRevision: revision, ...step.body } : { ...step.body }; slot = `${ctx?.projectId}|${revision}|${step.subject}`;
        }
        const reply = await call("POST", path, body, keyFor(slot, body));
        if (reply.status >= 400) {
          // A refusal is final for this attempt: the next press is a new attempt with a new key. An unknown outcome (a thrown network error) keeps the key.
          refused(slot);
          setProblem(errorText(reply)); setStatus("");
          if (reply.json.screen) { pending.current = true; startRefresh(() => router.refresh()); }
          return;
        }
        if (typeof reply.json.revision === "number") revision = reply.json.revision;
      }
      // A command on a read-only earlier view (`?view=`) that moves the project on (the final quote or the final authorize) shows the project's current step;
      // every other command keeps the view it was pressed on and asks for it again.
      const movesProject = ctx !== null && plan.steps.some(step => step.kind === "post" && /^\/projects\/[^/]+\/finals\//.test(step.path)) && new URLSearchParams(window.location.search).has("view");
      setStatus(plan.done); pending.current = true;
      if (movesProject) startRefresh(() => router.push(`/studio/projects/${ctx.projectId}`)); else startRefresh(() => router.refresh());
    } catch {
      setProblem("The simulation could not be reached. Nothing is retried for you; press the control again to repeat the same request."); setStatus("");
    } finally { gate.current = false; setBusy(false); }
  }

  async function advance(): Promise<void> {
    const ctx = latest.current.context;
    if (ctx === null) return;
    if (ctx.running.length === 0) { setProblem("Nothing is running, so there is nothing to advance."); setStatus(""); return; }
    if (gate.current) return; gate.current = true; setBusy(true); setProblem(""); setStatus("Advancing…");
    try {
      for (const operation of ctx.running) {
        const slot = `${ctx.projectId}|${ctx.revision}|advance:${operation.operationId}`;
        const body = { operationId: operation.operationId }, reply = await call("POST", `/projects/${ctx.projectId}/advance`, body, keyFor(slot, body));
        if (reply.status >= 400) { refused(slot); setProblem(errorText(reply)); setStatus(""); return; }
      }
      setStatus(`Advanced ${ctx.running.length === 1 ? "one operation" : `${ctx.running.length} operations`} by one step.`); pending.current = true; startRefresh(() => router.refresh());
    } catch { setProblem("The simulation could not be reached. Nothing is retried for you."); setStatus(""); } finally { gate.current = false; setBusy(false); }
  }

  async function saveBrief(): Promise<void> {
    const mode = document.querySelector('[data-st-screen="ST-02"]') ? "free" : "guided";
    const built = briefFromFields(mode, namedRead);
    if (!built.ok) { setProblem(built.message); setStatus(""); focusField(built.focus); return; }
    if (gate.current) return; gate.current = true; setBusy(true); setProblem(""); setStatus("Saving your brief…");
    try {
      const slot = "draft", body = { expectedRevision: 0, brief: built.brief };
      const reply = await call("POST", "/drafts", body, keyFor(slot, body));
      if (reply.status >= 400 || typeof reply.json.projectId !== "string") { refused(slot); setProblem(errorText(reply)); setStatus(""); return; }
      setStatus("Brief saved. Opening the review."); startRefresh(() => router.push(`/studio/projects/${reply.json.projectId}`));
    } catch { setProblem("The simulation could not be reached. Nothing is retried for you."); setStatus(""); } finally { gate.current = false; setBusy(false); }
  }

  async function startSession(): Promise<void> {
    if (gate.current) return; gate.current = true; setBusy(true); setProblem(""); setStatus("Starting…");
    try {
      const reply = await call("POST", "/config/session", { action: "start", scenarioId: scenario === "" ? null : scenario }, null);
      if (reply.status !== 200) { setProblem(errorText(reply)); setStatus(""); return; }
      setStatus(scenario === "" ? "A new simulated session started on the default path. Choose Guide Me or Create Freely." : "A new simulated session started on that scenario. Choose Guide Me or Create Freely.");
    } catch { setProblem("The simulation could not be reached."); setStatus(""); } finally { gate.current = false; setBusy(false); }
  }

  // One delegated listener: the screens carry no script of their own. It reads the latest props and state through the ref.
  useEffect(() => {
    function onClick(event: MouseEvent) {
      if (!(event.target instanceof Element) || latest.current.busy) return;
      const target = event.target.closest<HTMLElement>('button[data-st-action], a[data-action="resume"], a[data-nav="review-brief"], a[data-st-view]');
      if (target === null || target.getAttribute("aria-disabled") === "true" || target.hasAttribute("disabled")) return;
      if (target.matches('a[data-nav="review-brief"]')) { event.preventDefault(); void saveBrief(); return; }
      const ctx = latest.current.context;
      if (ctx === null) return;
      if (target.matches("a[data-st-view]")) {
        // A view tab soft-navigates: the router renders the server's answer without a document load, and the heading takes focus when the screen changes.
        const soft = softViewTarget(target.getAttribute("href"), target.hasAttribute("target") && target.getAttribute("target") !== "_self", event, ctx);
        if (soft !== null) { event.preventDefault(); pending.current = true; startRefresh(() => router.push(soft)); }
        return;
      }
      const action = target.matches('a[data-action="resume"]') ? "resume" : target.getAttribute("data-st-action") ?? "";
      event.preventDefault();
      const view = viewTargetFor(action, ctx);
      if (view !== null) { pending.current = true; startRefresh(() => router.push(view)); return; }
      void runPlan(planFor(action, ctx, dom, target.getAttribute("data-st-subject")));
    }
    document.addEventListener("click", onClick);
    setReady(true);
    return () => document.removeEventListener("click", onClick);
  });

  return <div className="st-sim-bar" data-st-sim-controls={props.mode} data-st-ready={ready ? "true" : "false"}>
    {props.mode === "start" ? <>
      <label>Scenario <select value={scenario} onChange={event => setScenario(event.target.value)} disabled={busy}>
        <option value="">Default path</option>
        {props.scenarios.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></label>
      <button type="button" className="button button-outline" disabled={busy} onClick={() => void startSession()}>Start a new simulated session</button>
    </> : null}
    {context !== null ? <>
      <button type="button" className="button button-outline" aria-disabled={busy || context.running.length === 0} data-st-sim="advance"
        onClick={() => { if (!busy) void advance(); }}>Advance simulation{context.running.length > 0 ? ` (${context.running.length} running)` : ""}</button>
      {["ST-11", "ST-12", "ST-13"].includes(context.screenId) && context.finalSourceVersionId !== null
        ? <button type="button" className="button button-outline" aria-disabled={busy} data-st-sim="final-quote"
          onClick={() => { if (!busy) void runPlan(planFor("inspect_final_quote", context, dom, null)); }}>Ask for the final quote (simulation)</button>
        : null}
      <nav aria-label="Views of this project"><ul>{context.views.map(view => <li key={view.href}><a className="text-link" href={view.href} data-st-view="true">{view.label}</a></li>)}</ul></nav>
    </> : null}
    <p className="meta" role="status" data-st-sim="status">{status}</p>
    {problem ? <p className="notice" role="alert" data-st-sim="problem">{problem}</p> : null}
  </div>;
}
