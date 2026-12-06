/** @jsxRuntime automatic */
/** @jsxImportSource react */
// M6a SM6: UI group C, ST-09 to ST-11 (progress, partial, compare and select). Replaces the SM0 stub and keeps its contract: export `ConceptsScreen`,
// taking one parsed public projection and nothing else.
//
// Display only. The component reads the projection it is given and renders it: three separately labelled concept cards, the per-slot receipt, the
// aggregate package summary, the support cases and the safe actions the server listed. It never decides anything: eligibility, stage and which
// actions exist come from the projection. It has no state, no timer, no clock and no network call, so a concept can only look saved when the
// projection says its image is stored. There is no percentage and no countdown anywhere. Controls are plain buttons carrying `data-st-action`; SM8
// wires them to the simulation engine, so until then they are announced as unavailable (aria-disabled) and do nothing.
//
// No stylesheet is imported here (a screen component must render in Node for unit tests): the route or page imports `./concepts.css`.
// Colours and type come from the shared role variables only, so both brands read the same markup.
import type { ConceptCardV1, CustomerBundleFinancialSummaryV1, CustomerErrorCode, CustomerLedgerReceiptV1, StudioScreenV1, SupportCaseViewV1 } from "@vynvori/contracts";
import { STUDIO_MOCK_FRAME } from "../../lib/spec-copy";
import type { StudioScreenProps } from "../types";

type ConceptsScreenData = Extract<StudioScreenV1, { screenId: "ST-09" | "ST-10" | "ST-11" }>;
const isConceptsScreen = (screen: StudioScreenV1): screen is ConceptsScreenData => screen.screenId === "ST-09" || screen.screenId === "ST-10" || screen.screenId === "ST-11";

const HEADINGS: Readonly<Record<ConceptsScreenData["screenId"], Readonly<{ eyebrow: string; title: string; lede: string }>>> = {
  "ST-09": {
    eyebrow: "Concepts · in progress",
    title: "Your three concepts",
    lede: "Each direction has its own concept, made separately, so one can finish before another. A concept counts as saved only once its image is stored. There is no countdown.",
  },
  "ST-10": {
    eyebrow: "Concepts · partly saved",
    title: "Some concepts are saved, some are not",
    lede: "The saved concepts are yours to look at now. Choosing one and moving on to a final waits until all three are saved or support has settled the rest.",
  },
  "ST-11": {
    eyebrow: "Concepts · compare",
    title: "Compare your three concepts",
    lede: "Three separate concepts, each tied to its direction. Choose one to continue with. The other two are kept.",
  },
};

/** One plain-language label per slot status. Never colour alone: the label is always printed. */
const SLOT_LABEL: Readonly<Record<ConceptCardV1["status"], string>> = {
  waiting: "Waiting to start",
  submitted: "Submitted",
  running: "In progress",
  artifact_persisting: "Saving the image",
  delivered: "Saved",
  verified_uncharged_failure: "Did not complete, not charged",
  under_review: "Under review",
  remedy_required: "Needs a remedy",
};

/** What the customer is told about a slot that has no saved image. Reasons are categories, never internals. */
const SLOT_REASON: Readonly<Partial<Record<ConceptCardV1["status"], string>>> = {
  waiting: "This concept has not started yet.",
  submitted: "This concept is submitted. Its image is not saved yet.",
  running: "This concept is in progress. Its image is not saved yet.",
  artifact_persisting: "The image is being stored. It shows as saved only once the store is confirmed.",
  verified_uncharged_failure: "This concept did not complete and you were not charged. Support can arrange another attempt, and it needs your new confirmation. Nothing starts on its own.",
  under_review: "The outcome of this concept is not confirmed. Your hold for it is kept, it is not shown as saved, and no second attempt is made while it is open.",
  remedy_required: "This concept needs a remedy from support. Your hold for it is kept and nothing is tried again on its own.",
};

const ERROR_MESSAGE: Readonly<Partial<Record<CustomerErrorCode, string>>> = {
  PROVIDER_OUTCOME_UNKNOWN: "One concept's outcome is not confirmed yet. Your hold for it is kept and nothing is tried again.",
  ARTIFACT_PERSISTENCE_UNCONFIRMED: "One concept was not stored safely, so it is not shown as saved. A case is open.",
  PARTIAL_DELIVERY: "Not every concept is saved yet. The saved ones are kept.",
  CONCEPT_MODEL_UNQUALIFIED: "The concept route is unavailable. Your operations and holds are kept and a case is open.",
  REMEDY_REQUIRED: "This package needs a remedy from support. Nothing is tried again on its own.",
  QUALITY_CASE_OPEN: "A quality case is open for this package.",
  RIGHTS_REVOKED: "The rights for a concept changed. It is kept but may not be selectable.",
  PACKAGE_CLOSURE_PENDING: "This package is closing. Nothing is forfeited until the closing step is confirmed.",
};
const GENERIC_ERROR_MESSAGE = "Something needs a look. Your concepts and holds are kept.";

const PACKAGE_STATE_LABEL: Readonly<Record<string, string>> = {
  quoted: "Quoted",
  authorized: "Authorized",
  partial: "Partly delivered",
  delivered_3_of_3: "All three delivered",
  refinements_open: "All three delivered, included refinements open",
  closure_pending: "Closing",
  closed: "Closed",
  remedy_pending: "Remedy pending",
};

const REFINEMENT_LABEL: Readonly<Record<string, string>> = {
  available: "Available",
  skipped: "Skipped for now, can be restored",
  pending: "In progress",
  unknown: "Under review, locked",
  used: "Used",
  forfeited: "Closed with the package",
};

const CASE_KIND_LABEL: Readonly<Record<SupportCaseViewV1["kind"], string>> = {
  financial_reconciliation: "Hold check",
  quality_issue: "Quality",
  lost_capability: "Route unavailable",
  partial_bundle: "Partly delivered package",
};
const CASE_STATE_LABEL: Readonly<Record<SupportCaseViewV1["state"], string>> = {
  open: "Open",
  under_review: "Under review",
  remedy_pending: "Remedy pending",
  resolved: "Resolved",
};

const credits = (units: number): string => `${units} ${units === 1 ? "credit" : "credits"}`;

/** The per-slot receipt line. Held, settled, released and held-for-review are kept apart; a saved concept whose hold is not settled says so. */
export function receiptLine(card: ConceptCardV1): string {
  const receipt: CustomerLedgerReceiptV1 | undefined = card.operation?.receipt;
  if (!receipt) return "No hold. Nothing is authorized for this concept.";
  switch (receipt.kind) {
    case "not_authorized": return "Not authorized. No hold.";
    case "reserved": return card.status === "delivered" ? `Saved. ${credits(receipt.heldUnits)} still held, settlement pending.` : `${credits(receipt.heldUnits)} held. Not settled.`;
    case "settled": return `${credits(receipt.settledUnits)} settled.`;
    case "released": return `${credits(receipt.releasedUnits)} released. Not charged.`;
    case "under_review": return `${credits(receipt.heldUnits)} held for review. Support case ${receipt.caseId}.`;
  }
}

/** A concept counts as saved only when it is delivered AND has a stored version. A delivered flag without a version is not enough. */
export const isSaved = (card: ConceptCardV1): boolean => card.status === "delivered" && card.versionId !== null;

const caseIdOf = (card: ConceptCardV1): string | null => {
  const operation = card.operation;
  return operation && (operation.state === "under_review" || operation.state === "remedy_required") ? operation.caseId : null;
};

/**
 * A control for one safe action. It is live only when the server lists the action in `availableActions` (SM8 attaches the click handler in
 * sim-controls.tsx). Any other action stays aria-disabled, in the tab order, with the reason as part of its accessible name instead of an id
 * reference, because the gallery renders many variants on one page and ids would collide.
 */
export function ConceptAction({ action, label, pressed, subject, allowed }: Readonly<{ action: string; label: string; allowed: readonly string[]; pressed?: boolean; subject?: string | undefined }>) {
  const live = allowed.includes(action);
  return <button type="button" className="button button-outline cs-action" data-st-action={action} data-st-subject={subject} {...(live ? {} : { "aria-disabled": "true" })} aria-pressed={pressed}>
    <span>{label}</span>{live ? null : <span className="cs-sr">, not available in this simulation yet</span>}
  </button>;
}

function ConceptCard({ card, screen }: Readonly<{ card: ConceptCardV1; screen: ConceptsScreenData }>) {
  const saved = isSaved(card), caseId = caseIdOf(card), n = card.slotNumber;
  const canSelect = screen.screenId === "ST-11" && saved && screen.availableActions.includes("select_concept");
  return <li className="cs-card" data-slot={n} data-state={card.status} data-selected={card.isSelected ? "true" : "false"}>
    <article aria-label={`Concept ${n} of 3: ${card.directionTitle}`}>
      {saved && card.safePreviewUrl
        ? <figure className="cs-figure">
          {/* biome-ignore lint/performance/noImgElement: static house art with fixed dimensions; next/image cannot load in the Node unit render and adds nothing for a placeholder */}
          <img className="cs-art" src={card.safePreviewUrl} alt={card.accessibleDescription} width={600} height={800} loading="lazy" decoding="async" />
          <figcaption className="meta">House art sample, not generated output</figcaption>
        </figure>
        : <div className="cs-figure cs-empty">
          <div className="cs-hatch" aria-hidden="true" />
          <p className="meta cs-desc">{card.accessibleDescription}</p>
        </div>}
      <div className="cs-body">
        <p className="meta cs-slot">Concept {n} of 3</p>
        <h3 className="cs-title">{card.directionTitle}</h3>
        <p className="cs-status"><span className="cs-tag" data-saved={saved ? "true" : "false"}>{SLOT_LABEL[card.status]}</span>{card.isSelected ? <span className="cs-tag cs-tag-selected">Selected</span> : null}</p>
        {saved ? null : <p className="cs-reason">{SLOT_REASON[card.status] ?? "This concept has no saved image."}</p>}
        <dl className="cs-facts">
          <div><dt>Hold and receipt</dt><dd>{receiptLine(card)}</dd></div>
          {card.receiptId ? <div><dt>Receipt</dt><dd><code>{card.receiptId}</code></dd></div> : null}
          {card.operation ? <div><dt>Operation</dt><dd><code>{card.operation.operationId}</code></dd></div> : null}
          {saved ? <div><dt>Version</dt><dd><code>{card.versionId}</code></dd></div> : null}
          <div><dt>Direction</dt><dd><code>{card.directionId}</code></dd></div>
          {caseId ? <div><dt>Support case</dt><dd><code>{caseId}</code></dd></div> : null}
          <div><dt>Rights</dt><dd>{card.sourceRightsSummary}</dd></div>
        </dl>
        {canSelect
          ? <ConceptAction action="select_concept" allowed={screen.availableActions} subject={card.versionId ?? undefined} label={card.isSelected ? `Concept ${n} is selected` : `Select concept ${n}`} pressed={card.isSelected} />
          : null}
      </div>
    </article>
  </li>;
}

function Financials({ financials }: Readonly<{ financials: CustomerBundleFinancialSummaryV1 }>) {
  const rows: readonly (readonly [string, string])[] = [
    ["Quoted for the package", credits(financials.quotedTotalUnits)],
    ["Most the package can hold", credits(financials.maximumAuthorizedHoldUnits)],
    ["Held now", credits(financials.currentlyReservedUnits)],
    ["Held for review", credits(financials.currentlyHeldForReviewUnits)],
    ["Settled so far", credits(financials.cumulativelySettledUnits)],
    ["Released so far", credits(financials.cumulativelyReleasedUnits)],
  ];
  return <section className="cs-money" aria-label="Package holds and receipts">
    <h3 className="meta">Package holds and receipts</h3>
    <dl className="cs-facts cs-facts-wide">
      {rows.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
      <div><dt>Receipts</dt><dd>{financials.receiptIds.length} of 3, one per concept</dd></div>
      {financials.supportCaseIds.length > 0 ? <div><dt>Support cases</dt><dd>{financials.supportCaseIds.map(id => <code key={id}>{id}</code>)}</dd></div> : null}
    </dl>
    <p className="meta cs-sample">{STUDIO_MOCK_FRAME.amount}</p>
  </section>;
}

export function ConceptsScreen({ screen }: StudioScreenProps) {
  if (!isConceptsScreen(screen)) return null; // Defensive: the registry only routes ST-09 to ST-11 here.
  const heading = HEADINGS[screen.screenId], cards = screen.conceptCards, savedCount = cards.filter(isSaved).length;
  const partial = screen.screenId === "ST-10", compare = screen.screenId === "ST-11";
  const refinements = screen.status?.refinements ?? [], packageState = screen.status?.packageState ?? null;
  const message = screen.recovery?.customerMessage ?? (screen.errorCode ? ERROR_MESSAGE[screen.errorCode] ?? GENERIC_ERROR_MESSAGE : null);
  const wantsSupport = screen.availableActions.includes("open_support");
  return <section className="cs" data-st-screen={screen.screenId} data-stage={screen.stage} aria-label={heading.title}>
    <header className="cs-head">
      <p className="meta">{heading.eyebrow}</p>
      <h2 className="display d3">{heading.title}</h2>
      <p className="cs-lede">{heading.lede}</p>
      <p className="cs-count" role="status"><strong>{savedCount} of 3</strong> concepts saved</p>
    </header>
    {message ? <section className="notice cs-notice" aria-label="What happened"><p>{message}</p></section> : null}
    {screen.supportCases.length > 0
      ? <section className="cs-cases" aria-label="Support">
        <h3 className="meta">Support</h3>
        <ul>{screen.supportCases.map(item => <li key={item.caseId}><p><span className="cs-tag">{CASE_KIND_LABEL[item.kind]}</span> <span className="cs-tag">{CASE_STATE_LABEL[item.state]}</span> <code>{item.caseId}</code></p><p>{item.publicMessage}</p></li>)}</ul>
      </section>
      : null}
    <ol className="cs-cards" aria-label="Concepts, one per direction">
      {cards.map(card => <ConceptCard key={card.slotNumber} card={card} screen={screen} />)}
    </ol>
    {partial ? <p className="cs-hold" role="note">Choosing a concept and moving to a final is held. It opens when all three concepts are saved, or when support settles the rest.</p> : null}
    {compare && refinements.length === 2
      ? <section className="cs-refine" aria-label="Included refinements">
        <h3 className="meta">Included refinements</h3>
        <ul>{refinements.map(slot => <li key={slot.ordinal}>Refinement {slot.ordinal} of 2: {REFINEMENT_LABEL[slot.state] ?? slot.state}. 0 additional credits.</li>)}</ul>
        <p className="meta">Choose a concept first. You can start or skip a refinement after that.</p>
      </section>
      : null}
    {compare && packageState ? <p className="cs-package" role="note">Package: {PACKAGE_STATE_LABEL[packageState] ?? packageState}.</p> : null}
    <div className="cs-actions">
      {wantsSupport ? <ConceptAction action="open_support" allowed={screen.availableActions} label="Ask support about this package" /> : null}
      {compare ? <a className="button button-outline cs-action" href={`${screen.route}/history`}><span>Inspect history</span></a> : null}
      <a className="button button-outline cs-action" href="/studio"><span>Leave safely, your work is kept</span></a>
    </div>
    <p className="meta cs-note">Leaving this page never starts, repeats or cancels anything.</p>
    <Financials financials={screen.bundleFinancials} />
  </section>;
}
