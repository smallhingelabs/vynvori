/** @jsxRuntime automatic */
/** @jsxImportSource react */
// M6a SM7: UI group D, ST-12 to ST-17 (guided refinements 1 and 2, final readiness and quote, final unavailable, final execution and review, history).
//
// Presentational only: every component takes one parsed public projection (`StudioScreenV1`) and renders it. There is no state, no hook, no clock, no
// timer, no fetch and no form post (the CSP is `form-action 'none'`). An action is a plain `<button type="button" data-st-action="...">`; SM8 attaches
// the behaviour. One control exists for every entry of `screen.availableActions` and for nothing else, except the controls a screen must always show
// (see `extra`). A control whose action cannot apply to the state on screen is rendered `aria-disabled` with its reason beside it,
// never silently hidden and never enabled: a refinement that is pending, unknown, used or closed can never offer "Generate".
//
// No stylesheet is imported here (Node cannot load `.css` in a unit test): `finish.css` is imported by the route or page that mounts this group.
// Every class is `st-fn-` prefixed. Wording the spec binds (doc 21 slot wording, doc 22 closure rules) is kept in `COPY` below because `spec-copy.ts` is not
// in this step's file list; the frame sentences come from `STUDIO_MOCK_FRAME`. Unapproved terms (the forfeiture of unused refinements) are a marked
// placeholder. A screen shows credits as whole sample units, never a currency, never a price, never a rate, never a percentage, never a deadline.
import type { ReactNode } from "react";
import type { CustomerErrorCode, SafeActionV1, StudioScreenV1 } from "@vynvori/contracts";
import { STUDIO_MOCK_FRAME } from "../../lib/spec-copy";
import type { StudioScreenProps } from "../types";

type ScreenOf<Id extends StudioScreenV1["screenId"]> = Extract<StudioScreenV1, { screenId: Id }>;
type Status = NonNullable<StudioScreenV1["status"]>;
type Slot = ScreenOf<"ST-12">["slot"];
type Quote = NonNullable<ScreenOf<"ST-14">["quote"]>;
type Operation = ScreenOf<"ST-16">["finalOperation"];
type OperationReceipt = Operation["receipt"];
type Version = ScreenOf<"ST-17">["savedVersions"][number];

// ---------- wording ----------

const COPY = {
  noExtraCredits: "No additional credits are used. This refinement is included in your package.",
  noSecondDebit: "Starting it never charges you a second time, and nothing here is billed again.",
  leavePage: "Leaving or closing this page only stops you watching. It does not cancel a refinement that has started and it does not release anything that is held.",
  skipReversible: "You can skip this refinement for now and restore it later, while the package is still open.",
  textFields: "Everything here is typed. No slider or gesture is needed.",
  slotLocked: "This refinement is locked while its outcome is checked. It is not used up and nothing is started again.",
  finalSeparate: "The final is a separate, new quote. It is not part of your package and nothing is charged until you authorize it.",
  finalNoGarment: "No garment, printing or shipping is included. Whether a file can be printed is decided separately and is not decided here.",
  forfeiture: "If a final is saved safely while included refinements are unused, the package closes and those refinements can no longer be used. Until then they stay available. This is placeholder wording: simulation, terms not approved.",
  forfeitureUnknown: "If the final's outcome is unknown, your refinements are held, not used up.",
  consent: "I have read the final quote, the notice about unused refinements and the terms above, and I authorize this final.",
  viewNotGuarantee: "A quote you can view is not a promise that you can buy it. The reasons beside the button come from the server.",
  noQuote: "No final quote is offered right now. Your saved versions are kept.",
  authorizeUnavailable: "Authorization is not available on this screen right now.",
  unavailableLead: "Nothing is deleted and nothing is bought for you. No final is charged and no new hold is placed.",
  notPrintQualified: "Not print-qualified. No print-ready claim is made for any version here.",
  noSuccessOverlay: "Nothing on this screen is a generated result. House art stands in for any image.",
  choiceNoMoney: "Choosing a version does not change what was reserved or settled, and it does not skip human print quality review.",
  printSeparate: "Print qualification is separate and is not decided here. A paid order is not permission to print.",
  noRetry: "Nothing is retried and nothing is started again from a refresh.",
  historyImmutable: "Saved versions are never changed. A past paid job cannot be edited from this list.",
  historyNoExport: "Opening the editor, buying an export and gallery sharing are outside this simulation.",
  genericError: "This step could not continue. Your saved work is unchanged.",
} as const;

const ERROR_COPY: Readonly<Partial<Record<CustomerErrorCode, string>>> = Object.freeze({
  AUTH_REQUIRED: "Sign in (simulation) is needed before this step.",
  PLAN_STALE: "The plan changed after this was shown. Nothing was charged.",
  QUOTE_STALE: "The quote changed after this was shown. Read the current quote before you decide.",
  QUOTE_EXPIRED: "This quote has expired. Check the quote again for a current one.",
  INSUFFICIENT_CREDITS: "The sample wallet does not cover this final. Nothing was reserved or charged.",
  STANDARD_FINAL_UNQUALIFIED: "A qualified Standard final is not available, so no final can be offered.",
  CONCEPT_MODEL_UNQUALIFIED: "The creation route is not available right now. Your saved work is kept.",
  DOWNSTREAM_USE_UNAVAILABLE: "No downstream use is available, so a final cannot be offered.",
  RIGHTS_INELIGIBLE: "The rights check does not allow a final to be offered.",
  RIGHTS_REVOKED: "A rights permission was withdrawn. Saved work is shown only as far as the rights allow.",
  PROVIDER_OUTCOME_UNKNOWN: "The outcome is not known yet. It is under review and nothing is retried.",
  ARTIFACT_PERSISTENCE_UNCONFIRMED: "The final could not be confirmed as saved safely, so it is not shown as delivered.",
  PARTIAL_DELIVERY: "Only part of the package was delivered. Saved work is kept.",
  QUALITY_CASE_OPEN: "A quality case is open for this version.",
  REMEDY_REQUIRED: "This is under review and a remedy is pending.",
  PACKAGE_CLOSURE_PENDING: "The package is closing. Your unused refinements are held, not used up, until the final is confirmed saved.",
  INCLUDED_REFINEMENT_UNAVAILABLE: "This included refinement is not available right now. It is not used up.",
  TERMS_NOT_APPROVED: "The terms for this step are not approved.",
  REGION_CHANGED: "Your region changed after this was shown. Check the quote again.",
  QUOTE_USE_MISMATCH: "The quote does not match the version you chose. Check the quote again.",
});
const errorText = (code: CustomerErrorCode): string => ERROR_COPY[code] ?? COPY.genericError;

const ACTION_LABELS: Readonly<Record<SafeActionV1, string>> = Object.freeze({
  approve_plan: "Approve these three directions", inspect_quote: "Check the quote", authorize_promo: "Claim the free preview", authorize_bundle: "Authorize package",
  view_partial: "View partial results", select_concept: "Select this concept", skip_refinement: "Skip for now", restore_refinement: "Restore this refinement",
  authorize_refinement: "Generate this refinement", inspect_final_quote: "Check the final quote again", authorize_final: "Authorize the final", use_version: "Use this version",
  save_version: "Save without using", request_quoted_revision: "Request another revision (a new quote)", report_quality: "Report a quality problem", open_support: "Ask for support",
  resume: "Continue viewing",
});

const CAPABILITY_WORDS = { available: "Available", unavailable: "Not available", under_review: "Under review" } as const;
const SLOT_WORDS: Readonly<Record<Slot["state"], string>> = Object.freeze({
  available: "Available", skipped: "Skipped, can be restored while the package is open", pending: "In progress", unknown: "Under review, locked", used: "Used", forfeited: "Closed",
});
const CLOSURE_WORDS = { final_delivered: "the final was saved", explicit_close: "the package was closed on request", approved_expiry: "the approved period ended" } as const;
const OPERATION_WORDS: Readonly<Record<Operation["state"], string>> = Object.freeze({
  queued: "Waiting to start", running: "In progress", artifact_persisting: "Saving the final safely", delivered: "Final saved",
  under_review: "Under review, not confirmed as saved", remedy_required: "Under review, remedy pending", verified_uncharged_failure: "Did not complete, not charged",
});
const PACKAGE_WORDS: Readonly<Record<string, string>> = Object.freeze({
  quoted: "Quoted", authorized: "Authorized", partial: "Partly delivered", delivered_3_of_3: "Three concepts delivered", refinements_open: "Open, refinements available",
  closure_pending: "Closing, waiting for the final", closed: "Closed", remedy_pending: "Remedy pending",
});
const PACKAGE_NOTES: Readonly<Record<string, string>> = Object.freeze({
  closure_pending: "Your unused included refinements are held, not used up, until the final is confirmed saved.",
  closed: "The package is closed. Closed refinements are not restored.",
  refinements_open: "The package is open, so unused included refinements are still available.",
});
const CASE_KIND_WORDS = { financial_reconciliation: "Reconciliation", quality_issue: "Quality", lost_capability: "Route unavailable", partial_bundle: "Partial package" } as const;
const CASE_STATE_WORDS = { open: "Open", under_review: "Under review", remedy_pending: "Remedy pending", resolved: "Resolved" } as const;
const KIND_WORDS = { concept: "Concept", promo_preview: "Free preview", refinement: "Refinement", final: "Final" } as const;

// ---------- small helpers ----------

/** A deterministic suffix so two renderings of different data on one page (the fixture gallery) never share an element id. No clock, no randomness. */
function digest(value: unknown): string {
  const text = JSON.stringify(value) ?? "";
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) hash = ((hash << 5) + hash + text.charCodeAt(index)) | 0;
  return (hash >>> 0).toString(36);
}
/** "2000-01-01T01:00:00.000Z" to "2000-01-01 01:00 UTC": string work only, so the screen never reads a clock. */
const formatInstant = (iso: string): string => (iso.length >= 16 ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : iso);
const units = (value: number): string => `${value} ${value === 1 ? "credit" : "credits"}`;
const words = (code: string): string => code.replace(/_/g, " ");
const refinementsOf = (status: Status | null): readonly Slot[] => status?.refinements ?? [];

// ---------- shared pieces ----------

function SampleAmount() {
  return <span className="st-fn-sample">Sample amount</span>;
}

function SimulationTerms() {
  return <p className="st-fn-terms meta">{STUDIO_MOCK_FRAME.terms}</p>;
}

type ActionSpec = Readonly<{ action: SafeActionV1; label?: string; primary?: boolean }>;

function Action({ action, label, primary, disabledBy }: Readonly<{ action: SafeActionV1; label: string; primary: boolean; disabledBy?: string }>) {
  return <button type="button" className={`button ${primary ? "button-primary" : "button-outline"} st-fn-action`} data-st-action={action}
    {...(disabledBy ? { "aria-disabled": true, "aria-describedby": disabledBy, "data-st-disabled": "true" } : {})}>{label}</button>;
}

const rank = (specs: readonly ActionSpec[], action: SafeActionV1): number => {
  const index = specs.findIndex(entry => entry.action === action);
  return index === -1 ? specs.length : index;
};

/**
 * One control for every entry of `availableActions` and nothing else (the rule of M6a-Plan section 7), in the order the screen lists them.
 * `reasons` maps an action that cannot apply to the state on screen to the id of the element that says why: that control is disabled and described by it.
 */
function ActionBar({ screen, specs, reasons, extra }: Readonly<{ screen: StudioScreenV1; specs: readonly ActionSpec[]; reasons?: Readonly<Partial<Record<SafeActionV1, string>>>; extra?: ReactNode }>) {
  const ordered = [...screen.availableActions].sort((a, b) => rank(specs, a) - rank(specs, b));
  if (!ordered.length && !extra) return null;
  return <div className="st-fn-actions" role="group" aria-label="Actions for this step">
    {ordered.map((action, index) => {
      const spec = specs.find(entry => entry.action === action);
      const reason = reasons?.[action];
      return <Action key={action} action={action} label={spec?.label ?? ACTION_LABELS[action]} primary={spec?.primary ?? index === 0} {...(reason ? { disabledBy: reason } : {})} />;
    })}
    {extra}
  </div>;
}

function Reasons({ items }: Readonly<{ items: readonly Readonly<{ id: string; text: string }>[] }>) {
  if (!items.length) return null;
  return <ul className="st-fn-reasons" aria-label="Why some actions are off">{items.map(item => <li key={item.id} id={item.id}>{item.text}</li>)}</ul>;
}

function ErrorNotice({ code, uid }: Readonly<{ code: CustomerErrorCode | null; uid: string }>) {
  if (!code) return null;
  return <p className="notice st-fn-error" role="alert" id={`st-fn-error-${uid}`} data-st-error={code}>{errorText(code)}</p>;
}

function Recovery({ screen }: Readonly<{ screen: StudioScreenV1 }>) {
  const recovery = screen.recovery;
  if (!recovery) return null;
  // The server's customer message is shown as written. A retry time is never read from the projection: a deadline is never invented.
  return <section className="notice st-fn-recovery" aria-label="Recovery" data-st-recovery={recovery.kind}>
    <p className="meta">Saved and safe</p>
    <p>{recovery.customerMessage}</p>
  </section>;
}

function SupportCases({ screen }: Readonly<{ screen: StudioScreenV1 }>) {
  if (!screen.supportCases.length) return null;
  return <section className="st-fn-cases" aria-label="Support cases">
    <h3 className="meta">Support</h3>
    <ul>{screen.supportCases.map(entry => <li key={entry.caseId} data-st-case={entry.caseId}>
      <span className="meta">{CASE_KIND_WORDS[entry.kind]} · {CASE_STATE_WORDS[entry.state]} · {entry.caseId}</span>
      <p>{entry.publicMessage}</p>
    </li>)}</ul>
  </section>;
}

function Shell({ screen, uid, title, lead, live, children }: Readonly<{ screen: StudioScreenV1; uid: string; title: string; lead?: string; live: string; children: ReactNode }>) {
  return <section className="st-fn" data-st-screen={screen.screenId} data-st-stage={screen.stage} aria-labelledby={`st-fn-h-${uid}`}>
    <header className="st-fn-head">
      <p className="meta">{screen.screenId} · {words(screen.stage)}</p>
      <h2 className="display d3 st-fn-title" id={`st-fn-h-${uid}`} tabIndex={-1}>{title}</h2>
      {lead ? <p className="lede st-fn-lead">{lead}</p> : null}
      <p className="st-fn-live meta" role="status" data-st-live="true">{live}</p>
    </header>
    <ErrorNotice code={screen.errorCode} uid={uid} />
    {children}
  </section>;
}

function Preview({ url, alt, caption }: Readonly<{ url: string | null; alt: string; caption: string }>) {
  return <figure className="st-fn-preview">
    {url ? <img src={url} alt={alt} width={600} height={800} /> : <div className="st-fn-frame" role="img" aria-label={`${alt} No image is available.`} />}
    <figcaption>{caption}</figcaption>
  </figure>;
}

function ReceiptLine({ receipt }: Readonly<{ receipt: OperationReceipt }>) {
  switch (receipt.kind) {
    case "not_authorized": return <>No credits were authorized.</>;
    case "reserved": return <>Reserved {units(receipt.heldUnits)}. Settled 0.</>;
    case "settled": return <>Settled {units(receipt.settledUnits)}.</>;
    case "released": return <>Released {units(receipt.releasedUnits)}. Nothing was charged.</>;
    case "under_review": return <>Held for review: {units(receipt.heldUnits)}. Case {receipt.caseId}.</>;
  }
}

function SlotGlance({ status, current }: Readonly<{ status: Status | null; current: number }>) {
  const slots = refinementsOf(status);
  if (!slots.length) return null;
  return <section className="st-fn-glance" aria-label="Both included refinements" data-st-slots="true">
    <h3 className="meta">Your two included refinements</h3>
    <ol>{slots.map(slot => <li key={slot.ordinal} data-st-slot={slot.ordinal} data-st-slot-state={slot.state}>
      <strong>Refinement {slot.ordinal} of 2{slot.ordinal === current ? " (this screen)" : ""}:</strong> {SLOT_WORDS[slot.state]}
    </li>)}</ol>
  </section>;
}

// ---------- ST-12 and ST-13 ----------

const REFINEMENT_BLOCK: Readonly<Record<"pending" | "unknown" | "used" | "forfeited", string>> = Object.freeze({
  pending: "This refinement has started. The same operation continues and a reload shows it again.",
  unknown: COPY.slotLocked,
  used: "This included refinement is used. Its result is saved and the slot stays used.",
  forfeited: "The package is closed, so this refinement can no longer be used.",
});
const blockedText = (state: Slot["state"]): string => (state === "skipped" ? "This refinement is skipped. Restore it first to use it." : state === "available" ? "" : REFINEMENT_BLOCK[state]);

function Refinement({ screen, uid }: Readonly<{ screen: ScreenOf<"ST-12"> | ScreenOf<"ST-13">; uid: string }>) {
  const slot = screen.slot, ordinal = slot.ordinal, open = slot.state === "available", skipped = slot.state === "skipped";
  const base = `st-fn-reason-${uid}`;
  // What each action needs: Generate and Skip need an available slot, Restore needs a skipped one. Anything else is shown, disabled, with the reason.
  const applies = (action: SafeActionV1): boolean => (action === "restore_refinement" ? skipped : action === "authorize_refinement" || action === "skip_refinement" ? open : true);
  const blocked = screen.availableActions.filter(action => !applies(action));
  const disabled = Object.fromEntries(blocked.map(action => [action, `${base}-${action}`])) as Partial<Record<SafeActionV1, string>>;
  const reasons = blocked.map(action => ({ id: `${base}-${action}`, text: action === "restore_refinement" ? "This refinement is not skipped, so there is nothing to restore." : blockedText(slot.state) }));
  const live = open ? "Ready. Nothing starts until you confirm." : `Refinement ${ordinal}: ${SLOT_WORDS[slot.state].toLowerCase()}.`;
  const operationId = "operationId" in slot ? slot.operationId : null;
  const delivered = slot.state === "used" ? slot.deliveredVersionId : null;
  const findPreview = (versionId: string | null) => (versionId ? screen.history.find(item => item.versionId === versionId)?.previewUrl ?? null : null);
  return <Shell screen={screen} uid={uid} title={`Guided refinement ${ordinal} of 2`} lead={`Included refinement ${ordinal} of 2. ${COPY.noExtraCredits}`} live={live}>
    <section className="st-fn-source" aria-label="Selected source" data-st-source={screen.sourceVersionId}>
      <h3 className="meta">Selected source</h3>
      <p>This refinement starts from <code>{screen.sourceVersionId}</code>. The source is kept exactly as it is.</p>
      <Preview url={findPreview(screen.sourceVersionId)} alt="Sample source version. House art stands in; nothing was generated." caption="Source version (house art sample)." />
    </section>
    <SlotGlance status={screen.status} current={ordinal} />
    <p className="notice st-fn-disclosure" data-st-disclosure="credits">{COPY.noExtraCredits} {COPY.noSecondDebit}</p>
    {open ? <fieldset className="st-fn-fields" data-st-fields="refinement">
      <legend>Describe the change</legend>
      <p className="meta">{COPY.textFields}</p>
      <label className="st-fn-field"><span>What should change</span><textarea name={`st-fn-change-${uid}`} rows={3} maxLength={300} required data-st-field="change" /></label>
      <label className="st-fn-field"><span>What must stay the same (one item per line)</span><textarea name={`st-fn-keep-${uid}`} rows={3} data-st-field="keep" /></label>
      <label className="st-fn-field"><span>Exact typography, if any</span><input type="text" name={`st-fn-type-${uid}`} maxLength={80} data-st-field="exact-typography" /></label>
      <label className="st-fn-field"><span>Constraints (one item per line)</span><textarea name={`st-fn-constraints-${uid}`} rows={3} data-st-field="constraints" /></label>
    </fieldset> : <section className="st-fn-state" aria-label="Refinement status" data-st-state={slot.state}>
      <dl className="st-fn-facts">
        <div><dt>Status</dt><dd>{SLOT_WORDS[slot.state]}</dd></div>
        {operationId ? <div><dt>Operation</dt><dd><code>{operationId}</code></dd></div> : null}
        {slot.state === "forfeited" ? <div><dt>Closed because</dt><dd>{CLOSURE_WORDS[slot.closureCause]}</dd></div> : null}
        {delivered ? <div><dt>Saved version</dt><dd><code>{delivered}</code></dd></div> : null}
      </dl>
      <p>{skipped ? COPY.skipReversible : blockedText(slot.state)}</p>
      {delivered ? <Preview url={findPreview(delivered)} alt="Sample refinement. House art stands in; nothing was generated." caption="Saved refinement (house art sample). Compare it with the source above." /> : null}
    </section>}
    {open ? <p>{COPY.skipReversible}</p> : null}
    <p className="notice st-fn-disclosure" data-st-disclosure="leave">{COPY.leavePage} {COPY.noRetry}</p>
    <Recovery screen={screen} />
    <SupportCases screen={screen} />
    <Reasons items={reasons} />
    <ActionBar screen={screen} specs={[{ action: "authorize_refinement", primary: true }, { action: "skip_refinement", primary: false }, { action: "restore_refinement", primary: true }, { action: "open_support", primary: false }]} reasons={disabled} />
    <SimulationTerms />
  </Shell>;
}

// ---------- ST-14 ----------

function Wallet({ quote }: Readonly<{ quote: Quote }>) {
  const { wallet } = quote, covers = wallet.availableUnits >= quote.maxHoldUnits;
  return <section className="st-fn-wallet" aria-label="Wallet before and after" data-st-wallet={covers ? "covers" : "short"}>
    <h3 className="meta">Your wallet <SampleAmount /></h3>
    <dl className="st-fn-facts">
      <div><dt>Available now</dt><dd>{units(wallet.availableUnits)}</dd></div>
      <div><dt>Reserved</dt><dd>{units(wallet.reservedUnits)}</dd></div>
      <div><dt>Held for review</dt><dd>{units(wallet.heldForReviewUnits)}</dd></div>
      <div><dt>Available after you authorize</dt><dd>{covers ? units(wallet.availableUnits - quote.maxHoldUnits) : "Not enough to authorize"}</dd></div>
    </dl>
    <p className="meta">{STUDIO_MOCK_FRAME.amount}</p>
  </section>;
}

function Terms({ quote }: Readonly<{ quote: Quote }>) {
  const terms = quote.paidTerms;
  const rows: readonly (readonly [string, string | null])[] = [
    ["Consent", terms.customerConsentTermsVersion], ["Expiry", terms.expiryTermsVersion], ["Partial remedy", terms.partialRemedyTermsVersion],
    ["Rights notice", terms.rightsNoticeVersion], ["Quality remedy", terms.qualityRemedyTermsVersion], ["Refinement closure", terms.refinementClosureNoticeVersion],
  ];
  return <section className="st-fn-terms-block" aria-label="Terms" data-st-terms="true">
    <h3 className="meta">Terms this quote refers to</h3>
    <dl className="st-fn-facts">{rows.map(([label, version]) => <div key={label}><dt>{label}</dt><dd>{version ? <code>{version}</code> : "Not applicable"}</dd></div>)}</dl>
    <SimulationTerms />
  </section>;
}

function Forfeiture({ status, noticeVersion }: Readonly<{ status: Status | null; noticeVersion: string | null }>) {
  const slots = refinementsOf(status);
  const unused = slots.filter(slot => slot.state === "available" || slot.state === "skipped").length;
  const used = slots.filter(slot => slot.state === "used").length;
  return <section className="st-fn-forfeit" aria-label="Unused refinements" data-st-forfeiture={noticeVersion ?? "none"}>
    <h3 className="meta">Before you authorize: unused refinements</h3>
    {slots.length ? <ul className="st-fn-slotlist">{slots.map(slot => <li key={slot.ordinal} data-st-slot={slot.ordinal} data-st-slot-state={slot.state}>Refinement {slot.ordinal} of 2: {SLOT_WORDS[slot.state]}</li>)}</ul> : null}
    {slots.length ? <p>{used} used, {unused} unused. You can still return to refine while the package is open and you have not authorized the final.</p> : null}
    <p data-st-disclosure="forfeiture">{COPY.forfeiture}</p>
    <p>{COPY.forfeitureUnknown}</p>
    <p className="meta">Notice version: {noticeVersion ? <code>{noticeVersion}</code> : "none"}</p>
  </section>;
}

function FinalQuote({ screen, uid }: Readonly<{ screen: ScreenOf<"ST-14">; uid: string }>) {
  const quote = screen.quote, reasonId = `st-fn-reason-${uid}`;
  if (!quote) {
    return <Shell screen={screen} uid={uid} title="Final quote" lead={COPY.noQuote} live="No final quote is offered right now.">
      <Recovery screen={screen} />
      <SupportCases screen={screen} />
      <ActionBar screen={screen} specs={[{ action: "open_support", primary: true }, { action: "save_version", primary: false }]} />
    </Shell>;
  }
  const hint = quote.authorizationHint, allowsAuthorize = screen.availableActions.includes("authorize_final"), canAuthorize = allowsAuthorize && hint.canAuthorize;
  const reasons = hint.reasonCodes.length ? hint.reasonCodes.map(errorText) : [allowsAuthorize ? COPY.genericError : COPY.authorizeUnavailable];
  const short = hint.reasonCodes.includes("INSUFFICIENT_CREDITS");
  const premium = quote.offerKind === "final_premium", caps = screen.status?.capabilities;
  return <Shell screen={screen} uid={uid} title="Final readiness and quote" lead={COPY.finalSeparate}
    live={canAuthorize ? "Quote ready. Nothing is reserved until you authorize." : "Quote shown. Authorization is not available."}>
    <section className="st-fn-source" aria-label="Version for the final" data-st-source={quote.sourceVersionId}>
      <h3 className="meta">The version this final would be made from</h3>
      <p><code>{quote.sourceVersionId}</code>. The final is made from exactly this version and no other.</p>
    </section>
    <SlotGlance status={screen.status} current={0} />
    <section className="st-fn-eligibility" aria-label="Final eligibility" data-st-tier={premium ? "premium" : "standard"}>
      <h3 className="meta">{premium ? "Premium final" : "Standard final"} · separate quote</h3>
      <dl className="st-fn-facts">
        <div><dt>Qualified Standard final</dt><dd>{caps ? CAPABILITY_WORDS[caps.qualifiedStandardFinal] : "Not known"}</dd></div>
        {premium || caps?.qualifiedPremiumFinal === "available" ? <div><dt>Qualified Premium final</dt><dd>{caps ? CAPABILITY_WORDS[caps.qualifiedPremiumFinal] : "Not known"}</dd></div> : null}
        <div><dt>Region</dt><dd>{caps?.region ?? "Not known"}</dd></div>
      </dl>
      <p className="meta">{COPY.printSeparate}</p>
    </section>
    <section className="st-fn-quote" aria-label="Quote" data-st-quote={quote.quoteId}>
      <dl className="st-fn-facts">
        <div><dt>Quoted total <SampleAmount /></dt><dd className="st-fn-figure">{units(quote.creditsQuoted)}</dd></div>
        <div><dt>Most that is held <SampleAmount /></dt><dd className="st-fn-figure">{units(quote.maxHoldUnits)}</dd></div>
        <div><dt>Quote expires</dt><dd><time dateTime={quote.expiresAt}>{formatInstant(quote.expiresAt)}</time></dd></div>
        <div><dt>Quote</dt><dd><code>{quote.quoteVersionId}</code></dd></div>
      </dl>
      <p>Included: one {premium ? "Premium" : "Standard"} final render of the version above. Not included: {quote.excluded.map(words).join(", ")}.</p>
      <p>{COPY.finalNoGarment}</p>
    </section>
    <Wallet quote={quote} />
    <Forfeiture status={screen.status} noticeVersion={quote.paidTerms.refinementClosureNoticeVersion} />
    <Terms quote={quote} />
    <section className="st-fn-consent" aria-label="Consent" data-st-consent={quote.consentTextVersion}>
      <label className="st-fn-choice"><input type="checkbox" required data-st-field="consent" aria-describedby={reasonId} /><span>{COPY.consent}</span></label>
      <div id={reasonId} className="st-fn-reason" data-st-can-authorize={canAuthorize ? "true" : "false"}>
        {canAuthorize ? <p>{COPY.viewNotGuarantee}</p> : <><p className="meta">Authorization is off for these reasons:</p><ul>{reasons.map(reason => <li key={reason}>{reason}</li>)}</ul></>}
        {short ? <p>Adding credits is outside this simulation. A top-up never authorizes a final by itself.</p> : null}
      </div>
    </section>
    <Recovery screen={screen} />
    <SupportCases screen={screen} />
    <ActionBar screen={screen} specs={[{ action: "authorize_final", primary: true }, { action: "inspect_final_quote", primary: false }, { action: "save_version", label: "Save and exit", primary: false }, { action: "open_support", primary: false }]}
      reasons={canAuthorize ? {} : { authorize_final: reasonId }}
      extra={allowsAuthorize ? null : <Action action="authorize_final" label={ACTION_LABELS.authorize_final} primary disabledBy={reasonId} />} />
  </Shell>;
}

// ---------- ST-15 ----------

function VersionList({ versions, label }: Readonly<{ versions: readonly Version[]; label: string }>) {
  if (!versions.length) return <p className="notice st-fn-empty" data-st-empty="versions">No saved versions yet.</p>;
  return <ol className="st-fn-versions" aria-label={label}>
    {versions.map(item => <li key={item.versionId} data-st-version={item.versionId} data-st-kind={item.kind}>
      <article className="st-fn-version" aria-label={`${KIND_WORDS[item.kind]}: ${item.label}`}>
        <p className="meta">{KIND_WORDS[item.kind]} · {item.saved ? "Saved" : "Not saved by you"} · <time dateTime={item.createdAt}>{formatInstant(item.createdAt)}</time></p>
        <h4>{item.label}</h4>
        <p className="meta">Version <code>{item.versionId}</code>{item.parentVersionId ? <> · from <code>{item.parentVersionId}</code></> : " · a first version"}</p>
        <p>{item.rightsSummary}</p>
        {item.previewUrl ? <img src={item.previewUrl} alt={`${item.label}. House art stands in; nothing was generated.`} width={300} height={400} /> : <p className="meta">No image is available for this version.</p>}
      </article>
    </li>)}
  </ol>;
}

function FinalUnavailable({ screen, uid }: Readonly<{ screen: ScreenOf<"ST-15">; uid: string }>) {
  const caps = screen.status?.capabilities;
  const rows: readonly (readonly [string, keyof typeof CAPABILITY_WORDS])[] = caps ? [
    ["Qualified Standard final", caps.qualifiedStandardFinal], ["Qualified Premium final", caps.qualifiedPremiumFinal],
    ["Digital art export", caps.digitalArtExportLicensed], ["Garment production", caps.garmentProductionQualified],
  ] : [];
  return <Shell screen={screen} uid={uid} title="Final rendering unavailable" lead={COPY.unavailableLead} live="No final can be started. Your saved versions are kept.">
    <section className="st-fn-why" aria-label="Why a final is unavailable" data-st-reasons="true">
      <h3 className="meta">Why</h3>
      {screen.reasonCodes.length
        ? <ul>{screen.reasonCodes.map(code => <li key={code} data-st-reason={code}>{errorText(code)}</li>)}</ul>
        : <p>A qualified final is not available for your region, your rights or this print target right now.</p>}
      <p className="notice st-fn-disclosure" data-st-disclosure="not-print-qualified">{COPY.notPrintQualified}</p>
      <p>{COPY.noSuccessOverlay}</p>
    </section>
    {rows.length ? <section className="st-fn-caps" aria-label="What is available" data-st-region={caps?.region}>
      <h3 className="meta">What is available in your region ({caps?.region})</h3>
      <dl className="st-fn-facts">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{CAPABILITY_WORDS[value]}</dd></div>)}</dl>
      <p className="meta">Each line is separate. A permitted preview in the editor or a digital export is not a final, and none of this promises a printed garment.</p>
      {caps?.rightsSummary ? <p>{caps.rightsSummary}</p> : null}
    </section> : null}
    <Recovery screen={screen} />
    <SupportCases screen={screen} />
    <section className="st-fn-saved" aria-label="Your saved versions">
      <h3 className="meta">Your saved versions</h3>
      <p>Nothing is deleted. Each version keeps its rights label, and an eligible output stays available only as far as your actual rights allow.</p>
      <VersionList versions={screen.savedVersions} label="Saved versions" />
    </section>
    <ActionBar screen={screen} specs={[{ action: "save_version", label: "Save my work", primary: true }, { action: "use_version", label: "Use in the editor preview", primary: false }, { action: "open_support", label: "Ask for support or status", primary: false }]} />
  </Shell>;
}

// ---------- ST-16 ----------

function FinalReview({ screen, uid }: Readonly<{ screen: ScreenOf<"ST-16">; uid: string }>) {
  const operation = screen.finalOperation, delivered = operation.state === "delivered";
  const caseId = "caseId" in operation ? operation.caseId : null;
  const packageState = screen.status?.packageState ?? null;
  const reportable = screen.availableActions.includes("report_quality");
  const version = operation.state === "delivered" ? operation.persistedVersionId : null;
  const preview = version ? screen.history.find(item => item.versionId === version)?.previewUrl ?? null : null;
  const earlier = !delivered && screen.finalVersionId ? screen.finalVersionId : null;
  const inFlight = operation.state === "queued" || operation.state === "running" || operation.state === "artifact_persisting";
  return <Shell screen={screen} uid={uid} title={OPERATION_WORDS[operation.state]} lead={COPY.finalNoGarment}
    live={`${OPERATION_WORDS[operation.state]}. ${COPY.noRetry}`}>
    <section className="st-fn-op" aria-label="Final status" data-st-state={operation.state} {...(delivered ? { "data-st-delivered": "true" } : {})}>
      <dl className="st-fn-facts">
        <div><dt>Operation</dt><dd><code>{operation.operationId}</code></dd></div>
        <div><dt>Status</dt><dd>{OPERATION_WORDS[operation.state]}</dd></div>
        {version ? <div><dt>Saved version</dt><dd><code>{version}</code></dd></div> : null}
        {"receiptId" in operation.receipt ? <div><dt>Receipt</dt><dd><code>{operation.receipt.receiptId}</code></dd></div> : null}
        <div><dt>Credits</dt><dd><ReceiptLine receipt={operation.receipt} /></dd></div>
        {caseId ? <div><dt>Case</dt><dd><code>{caseId}</code></dd></div> : null}
        {packageState ? <div><dt>Package</dt><dd>{PACKAGE_WORDS[packageState] ?? words(packageState)}</dd></div> : null}
      </dl>
      {inFlight ? <p>The final is not saved yet. The same operation continues if you leave or reload, and nothing is started again.</p> : null}
      {operation.state === "under_review" || operation.state === "remedy_required" ? <p>The result is not confirmed as saved, and nothing here says it was cancelled. A case is open and nothing is retried.</p> : null}
      {operation.state === "verified_uncharged_failure" ? <p>The final did not complete and you were not charged. A new attempt needs a new quote and a new confirmation.</p> : null}
      {packageState && PACKAGE_NOTES[packageState] ? <p>{PACKAGE_NOTES[packageState]}</p> : null}
      {delivered ? <Preview url={preview} alt="Sample final. House art stands in; nothing was generated." caption="Saved final (house art sample). Its rights label and quality advisory stay with the version." /> : null}
      {earlier ? <p data-st-earlier={earlier}>Your earlier final <code>{earlier}</code> is unchanged.</p> : null}
    </section>
    <ul className="st-fn-disclosures">
      <li>{COPY.printSeparate}</li>
      {delivered ? <li>{COPY.choiceNoMoney}</li> : null}
    </ul>
    <Recovery screen={screen} />
    <SupportCases screen={screen} />
    {reportable ? <label className="st-fn-field st-fn-report"><span>Describe the problem (optional)</span><textarea name={`st-fn-report-${uid}`} rows={3} maxLength={1000} data-st-field="quality-description" /></label> : null}
    <ActionBar screen={screen} specs={[{ action: "use_version", primary: true }, { action: "save_version", primary: false }, { action: "request_quoted_revision", primary: false }, { action: "report_quality", primary: false }, { action: "open_support", primary: false }]} />
  </Shell>;
}

// ---------- ST-17 ----------

function History({ screen, uid }: Readonly<{ screen: ScreenOf<"ST-17">; uid: string }>) {
  const versions = screen.savedVersions, final = versions.find(item => item.kind === "final" && item.saved);
  return <Shell screen={screen} uid={uid} title={final ? "Project complete" : "Version history"}
    lead={final ? "A final is saved. Every earlier version is kept exactly as it was." : "Your saved versions. This project is not complete until a final is saved."}
    live={versions.length ? `${versions.length} saved ${versions.length === 1 ? "version" : "versions"}.` : "No versions are saved yet."}>
    <section className="st-fn-timeline" aria-label="Version timeline" data-st-complete={final ? "true" : "false"}>
      <h3 className="meta">From first idea to final, oldest first</h3>
      <VersionList versions={versions} label="Versions, oldest first" />
    </section>
    <p className="notice st-fn-disclosure" data-st-disclosure="immutable">{COPY.historyImmutable}</p>
    <p className="meta">{COPY.historyNoExport}</p>
    <Recovery screen={screen} />
    <SupportCases screen={screen} />
    <ActionBar screen={screen} specs={[{ action: "use_version", label: "Use a version as the new selection", primary: true }, { action: "save_version", primary: false }, { action: "open_support", primary: false }]} />
  </Shell>;
}

// ---------- entry points ----------

/** A neutral placeholder while a projection loads. It is `aria-busy`, shows no percentage and no progress claim. */
export function FinishSkeleton() {
  return <section className="st-fn st-fn-skeleton" aria-busy="true" aria-label="Loading this step" data-st-skeleton="finish">
    <p className="meta" role="status">Loading this step. Nothing has changed.</p>
    <div className="st-fn-bar" aria-hidden="true" /><div className="st-fn-bar" aria-hidden="true" />
  </section>;
}

export function FinishScreen({ screen }: StudioScreenProps) {
  const uid = digest(screen);
  switch (screen.screenId) {
    case "ST-12": case "ST-13": return <Refinement screen={screen} uid={uid} />;
    case "ST-14": return <FinalQuote screen={screen} uid={uid} />;
    case "ST-15": return <FinalUnavailable screen={screen} uid={uid} />;
    case "ST-16": return <FinalReview screen={screen} uid={uid} />;
    case "ST-17": return <History screen={screen} uid={uid} />;
    default: return <section className="notice st-fn-unsupported" data-st-unsupported={screen.screenId} aria-label={`${screen.screenId} is not a finish screen`}>
      <p>{screen.screenId} is not part of the finish group.</p>
    </section>;
  }
}
