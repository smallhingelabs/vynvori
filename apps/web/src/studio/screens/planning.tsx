/** @jsxRuntime automatic */
/** @jsxImportSource react */
// M6a SM5: UI group B, ST-04 to ST-08 (Director planning, three-direction plan review, offer choice, promotional preview, package quote and consent).
//
// Presentational only: every component takes one parsed public projection (`StudioScreenV1`) and renders it. There is no state, no hook, no clock, no
// timer, no fetch and no form post (the CSP is `form-action 'none'`). An action is a plain `<button type="button" data-st-action="...">`; SM8 attaches
// the behaviour. A control is enabled only for an entry of `screen.availableActions`; the two controls the screen shows beyond that list
// (`authorize_promo` on ST-06 and `authorize_bundle` on ST-08, when not listed) are rendered `aria-disabled` with the reason beside them, never silently hidden.
//
// No stylesheet is imported here (Node cannot load `.css` in a unit test): `planning.css` is imported by the route or page that mounts this group.
// Every class is `st-pl-` prefixed. Wording that the spec binds is the doc 21 slot wording and is kept in `COPY` below because `spec-copy.ts` is not in
// this step's file list; the frame sentences come from `STUDIO_MOCK_FRAME`. A screen shows credits as whole sample units, never a currency.
import type { ReactNode } from "react";
import type { CustomerErrorCode, SafeActionV1, StudioScreenV1 } from "@vynvori/contracts";
import { STUDIO_MOCK_FRAME } from "../../lib/spec-copy";
import type { StudioScreenProps } from "../types";

type ScreenOf<Id extends StudioScreenV1["screenId"]> = Extract<StudioScreenV1, { screenId: Id }>;
type Status = NonNullable<StudioScreenV1["status"]>;
type Operation = NonNullable<ScreenOf<"ST-07">["promoOperation"]>;
type Quote = NonNullable<ScreenOf<"ST-08">["quote"]>;
type Direction = Readonly<{ directionId: string; title: string; rationale: string; visualIntent: string; risks: readonly string[] }>;

// ---------- wording ----------

const COPY = {
  planningNotBilled: "No artwork credits used. Planning your three directions is not billed to your credits.",
  planningNoImages: "Directions are written plans. No images are made at this step.",
  planningNotTimed: "Stages are not timed and nothing here promises when planning will finish. Leaving this page does not restart the job, and a reload shows the same job.",
  approvalNoCharge: "Approving does not charge you and does not start any concept. One new concept is made for each approved direction, and only after you authorize a package. Concept slots do not exist until then.",
  draftNoHash: "A draft plan has no approval hash and no approved version. It cannot authorize a purchase.",
  promoZero: "The free preview uses 0 customer credits. It is one preview, separate from the paid package, and it is a preview, not a final print file.",
  promoNoOffset: "A paid concept for the same direction later is a separate new generation. The free preview is not offset against it.",
  promoNeverTwice: "Reloading this page never starts a second preview and never resets your claim.",
  packageOutputs: "Three new concepts, one for each approved direction, and up to two optional guided refinements.",
  finalSeparate: "Final rendering is sold separately. No garment, digital export, printing or shipping is included in this quote.",
  viewNotGuarantee: "A quote you can view is not a promise that you can buy it. The reasons beside the button come from the server.",
  topUp: "Adding credits is outside this simulation. A top-up never authorizes a package by itself.",
  reserveNote: "A reserve is held when you authorize and is settled only when a concept is saved safely. How any difference is handled is a placeholder.",
  consent: "I have read the quote, the exclusions and the terms above, and I authorize this package.",
  noQuote: "No package quote is offered right now. Your approved plan is kept.",
  authorizeUnavailable: "Authorization is not available on this screen right now.",
  promoNotClaimable: "The free preview cannot be claimed on this screen right now.",
  genericError: "This step could not continue. Your saved work is unchanged.",
} as const;

const ERROR_COPY: Readonly<Partial<Record<CustomerErrorCode, string>>> = Object.freeze({
  AUTH_REQUIRED: "Sign in (simulation) is needed before this step.",
  SSO_BRIDGE_UNAVAILABLE: "Sign-in is unavailable right now. Your brief is kept.",
  PLAN_NOT_APPROVED: "The plan is not approved yet, so this step is not open.",
  PLAN_STALE: "The plan changed after this was shown. The earlier quote no longer applies, and nothing was charged.",
  QUOTE_STALE: "The quote changed after this was shown. Read the current quote before you decide.",
  QUOTE_EXPIRED: "This quote has expired. Check the quote again for a current one. A top-up never authorizes an old quote.",
  INSUFFICIENT_CREDITS: "The sample wallet does not cover this package. Nothing was reserved or charged.",
  CONCEPT_MODEL_UNQUALIFIED: "Concept creation is not available right now, so a package cannot be authorized. Your plan is kept.",
  STANDARD_FINAL_UNQUALIFIED: "A qualified Standard final is not available, so a package cannot be offered.",
  DOWNSTREAM_USE_UNAVAILABLE: "No downstream use is available for this package, so it cannot be offered.",
  RIGHTS_INELIGIBLE: "The rights check does not allow this package to be offered.",
  PROMO_ALREADY_USED: "The free preview was already used for this identity.",
  PROVIDER_OUTCOME_UNKNOWN: "The outcome is not known yet. It is under review and nothing is retried.",
  ARTIFACT_PERSISTENCE_UNCONFIRMED: "The preview could not be confirmed as saved safely, so it is not shown as delivered.",
  TERMS_NOT_APPROVED: "The terms for this step are not approved.",
  REGION_CHANGED: "Your region changed after this was shown. Check the quote again.",
  RIGHTS_REVOKED: "A rights permission was withdrawn. This step is closed.",
  QUOTE_USE_MISMATCH: "The quote does not match the use you chose. Check the quote again.",
});
const errorText = (code: CustomerErrorCode): string => ERROR_COPY[code] ?? COPY.genericError;
/** Per-use wording: a reason shown under one downstream use must not read as a verdict on the whole quote. */
const USE_REASON_COPY: Readonly<Partial<Record<CustomerErrorCode, string>>> = Object.freeze({
  RIGHTS_INELIGIBLE: "Rights are not verified for this use.", DOWNSTREAM_USE_UNAVAILABLE: "This use is not available.", RIGHTS_REVOKED: "A rights permission for this use was withdrawn.",
  REGION_CHANGED: "This use changed with your region.",
});
const useReasonText = (code: CustomerErrorCode): string => USE_REASON_COPY[code] ?? errorText(code);

const ACTION_LABELS: Readonly<Record<SafeActionV1, string>> = Object.freeze({
  approve_plan: "Approve these three directions", inspect_quote: "Check the quote", authorize_promo: "Claim the free preview", authorize_bundle: "Authorize package",
  view_partial: "View partial results", select_concept: "Select this concept", skip_refinement: "Skip this refinement", restore_refinement: "Restore this refinement",
  authorize_refinement: "Authorize this refinement", inspect_final_quote: "Check the final quote", authorize_final: "Authorize the final", use_version: "Use this version",
  save_version: "Save this version", request_quoted_revision: "Request a quoted revision", report_quality: "Report a quality problem", open_support: "Ask for support",
  resume: "Continue viewing",
});

const CAPABILITY_WORDS = { available: "Available", unavailable: "Not available", under_review: "Under review" } as const;
const RIGHTS_WORDS = { commercial_use_permitted: "Commercial use permitted", preview_only: "Preview only", not_permitted: "Not permitted", unverified: "Not verified" } as const;
const USE_STATUS_WORDS = { eligible: "Eligible", ineligible: "Not eligible", under_review: "Under review" } as const;
const USE_LABELS = { digital_art_export: "Digital art export", personalized_garment: "Personalized garment" } as const;
const COMPONENT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  three_new_concepts: "Three new concepts, one for each approved direction", two_optional_included_refinements: "Up to two optional guided refinements",
  one_optional_intro_preview: "One optional free preview", standard_final_render: "Standard final render", premium_final_render: "Premium final render",
  digital_art_export: "Digital art export", composition_export: "Composition export", personalized_garment: "A personalized garment", printing: "Printing", shipping: "Shipping",
});
const componentLabel = (code: string): string => COMPONENT_LABELS[code] ?? code.replace(/_/g, " ");
const PROMO_WORDS = { eligible: "Eligible", already_used: "Already used", ineligible: "Not eligible", unavailable: "Not available", under_review: "Claim under review" } as const;
const CASE_KIND_WORDS = { financial_reconciliation: "Reconciliation", quality_issue: "Quality", lost_capability: "Route unavailable", partial_bundle: "Partial package" } as const;
const CASE_STATE_WORDS = { open: "Open", under_review: "Under review", remedy_pending: "Remedy pending", resolved: "Resolved" } as const;
const OPERATION_WORDS: Readonly<Record<Operation["state"], string>> = Object.freeze({
  queued: "Waiting to start", running: "In progress", artifact_persisting: "Saving the preview safely", delivered: "Preview saved", under_review: "Under review",
  remedy_required: "Under review, remedy pending", verified_uncharged_failure: "Did not complete, not charged",
});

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

function directionsOf(status: Status | null): readonly Direction[] {
  const plan = status?.plan;
  return plan && plan.kind !== "unapproved" ? plan.directions : [];
}

// ---------- shared pieces ----------

function SampleAmount() {
  return <span className="st-pl-sample">Sample amount</span>;
}

function SimulationTerms() {
  return <p className="st-pl-terms meta">{STUDIO_MOCK_FRAME.terms}</p>;
}

type ActionSpec = Readonly<{ action: SafeActionV1; label?: string; primary?: boolean }>;

function Action({ action, label, primary, disabledBy }: Readonly<{ action: SafeActionV1; label: string; primary: boolean; disabledBy?: string }>) {
  return <button type="button" className={`button ${primary ? "button-primary" : "button-outline"} st-pl-action`} data-st-action={action}
    {...(disabledBy ? { "aria-disabled": true, "aria-describedby": disabledBy, "data-st-disabled": "true" } : {})}>{label}</button>;
}

const rank = (specs: readonly ActionSpec[], action: SafeActionV1): number => {
  const index = specs.findIndex(entry => entry.action === action);
  return index === -1 ? specs.length : index;
};

/** One control for every entry of `availableActions` and nothing else (the rule of M6a-Plan section 7), in the order the screen lists them. */
function ActionBar({ screen, specs, extra, placed }: Readonly<{ screen: StudioScreenV1; specs: readonly ActionSpec[]; extra?: ReactNode; placed?: readonly SafeActionV1[] }>) {
  const ordered = screen.availableActions.filter(action => !placed?.includes(action)).sort((a, b) => rank(specs, a) - rank(specs, b));
  if (!ordered.length && !extra) return null;
  return <div className="st-pl-actions" role="group" aria-label="Actions for this step">
    {ordered.map((action, index) => {
      const spec = specs.find(entry => entry.action === action);
      return <Action key={action} action={action} label={spec?.label ?? ACTION_LABELS[action]} primary={spec?.primary ?? index === 0} />;
    })}
    {extra}
  </div>;
}

function ErrorNotice({ code, uid }: Readonly<{ code: CustomerErrorCode | null; uid: string }>) {
  if (!code) return null;
  return <p className="notice st-pl-error" role="alert" id={`st-pl-error-${uid}`} data-st-error={code}>{errorText(code)}</p>;
}

function Recovery({ screen }: Readonly<{ screen: StudioScreenV1 }>) {
  const recovery = screen.recovery;
  if (!recovery) return null;
  // The server's customer message is shown as written. A retry time is never read from the projection: a deadline is never invented.
  return <section className="notice st-pl-recovery" aria-label="Recovery" data-st-recovery={recovery.kind}>
    <p className="meta">Saved and safe</p>
    <p>{recovery.customerMessage}</p>
  </section>;
}

function SupportCases({ screen }: Readonly<{ screen: StudioScreenV1 }>) {
  if (!screen.supportCases.length) return null;
  return <section className="st-pl-cases" aria-label="Support cases">
    <h3 className="meta">Support</h3>
    <ul>{screen.supportCases.map(entry => <li key={entry.caseId} data-st-case={entry.caseId}>
      <span className="meta">{CASE_KIND_WORDS[entry.kind]} · {CASE_STATE_WORDS[entry.state]} · {entry.caseId}</span>
      <p>{entry.publicMessage}</p>
    </li>)}</ul>
  </section>;
}

function CapabilityNotice({ status }: Readonly<{ status: Status | null }>) {
  const concept = status?.capabilities.concept;
  if (!concept || concept === "available") return null;
  return <p className="notice st-pl-capability" data-st-capability="concept">
    {concept === "unavailable" ? "Concept creation is not available right now. Your plan stays saved and no package can be authorized." : "Concept availability is being checked. Your plan stays saved."}
  </p>;
}

function BriefSummary({ brief }: Readonly<{ brief: ScreenOf<"ST-04">["brief"] }>) {
  return <section className="st-pl-brief" aria-label="Your brief">
    <h3 className="meta">Your brief · revision {brief.revision}</h3>
    <p>{brief.summary}</p>
    <dl className="st-pl-facts">
      <div><dt>Exact text</dt><dd>{brief.exactText.length ? brief.exactText.join(", ") : "None"}</dd></div>
      <div><dt>References</dt><dd>{brief.referenceCount}</dd></div>
      <div><dt>Rights acknowledged</dt><dd>{brief.rightsAcknowledged ? "Yes" : "No"}</dd></div>
    </dl>
  </section>;
}

function Shell({ screen, uid, title, lead, live, children }: Readonly<{ screen: StudioScreenV1; uid: string; title: string; lead?: string; live: string; children: ReactNode }>) {
  return <section className="st-pl" data-st-screen={screen.screenId} data-st-stage={screen.stage} aria-labelledby={`st-pl-h-${uid}`}>
    <header className="st-pl-head">
      <p className="meta">{screen.screenId} · {screen.stage.replace(/_/g, " ")}</p>
      <h2 className="display d3 st-pl-title" id={`st-pl-h-${uid}`} tabIndex={-1}>{title}</h2>
      {lead ? <p className="lede st-pl-lead">{lead}</p> : null}
      <p className="st-pl-live meta" role="status" data-st-live="true">{live}</p>
    </header>
    <ErrorNotice code={screen.errorCode} uid={uid} />
    {children}
  </section>;
}

function DirectionCards({ directions, mark }: Readonly<{ directions: readonly Direction[]; mark?: string | null }>) {
  return <ol className="st-pl-dirs" aria-label="Three directions">
    {directions.map((direction, index) => <li key={direction.directionId}>
      <article className="st-pl-dir" aria-label={`Direction ${index + 1} of 3: ${direction.title}`} data-st-direction={direction.directionId}>
        <p className="meta">Direction {index + 1} of 3{mark === direction.directionId ? " · chosen" : ""}</p>
        <h3 className="display d4">{direction.title}</h3>
        <p>{direction.rationale}</p>
        <p className="st-pl-intent"><span className="meta">Visual intent</span><br />{direction.visualIntent}</p>
        {direction.risks.length ? <>
          <p className="meta">Rights and quality notes</p>
          <ul className="st-pl-risks">{direction.risks.map(risk => <li key={risk}>{risk}</li>)}</ul>
        </> : null}
      </article>
    </li>)}
  </ol>;
}

// ---------- ST-04 ----------

function DirectorPlanning({ screen, uid }: Readonly<{ screen: ScreenOf<"ST-04">; uid: string }>) {
  const quota = screen.recovery?.kind === "director_quota_reached";
  return <Shell screen={screen} uid={uid} title={quota ? "Planning allowance used for now" : "Preparing three creative directions"} lead={COPY.planningNoImages}
    live={quota ? "Your brief is saved. No plan was made." : "Planning is in progress. This page changes only when the server reports a change."}>
    <BriefSummary brief={screen.brief} />
    <p className="notice st-pl-disclosure" data-st-disclosure="nonbillable">{COPY.planningNotBilled}</p>
    {quota ? null : <div className="st-pl-activity" role="group" aria-label="Planning activity" data-st-job={screen.plannerJobId}>
      <span className="st-pl-pulse" aria-hidden="true" />
      <p>Planning job <code>{screen.plannerJobId}</code>. {COPY.planningNotTimed}</p>
    </div>}
    <Recovery screen={screen} />
    <ActionBar screen={screen} specs={[{ action: "resume", label: quota ? "Back to your saved brief" : "Continue viewing", primary: true }]} />
  </Shell>;
}

// ---------- ST-05 ----------

function DirectorReview({ screen, uid }: Readonly<{ screen: ScreenOf<"ST-05">; uid: string }>) {
  const plan = screen.plan;
  return <Shell screen={screen} uid={uid} title={plan.kind === "approved" ? "Your three directions are approved" : "Review your three directions"}
    lead="Each direction becomes one new concept after you authorize a package."
    live={plan.kind === "approved" ? "Plan approved. Nothing was charged." : "Plan ready for your review. Nothing is approved or charged yet."}>
    <section className="st-pl-plan" aria-label={plan.kind === "approved" ? "Approved plan" : "Draft plan"} data-st-plan={plan.kind}>
      <p className="meta">{plan.kind === "approved" ? "Approved plan" : "Draft plan"}</p>
      {plan.kind === "approved"
        ? <dl className="st-pl-facts">
          <div><dt>Plan version</dt><dd><code>{plan.planVersionId}</code></dd></div>
          <div><dt>Approved revision</dt><dd>{plan.approvedPlanRevision}</dd></div>
          <div><dt>Brief version</dt><dd><code>{plan.briefVersionId}</code></dd></div>
          <div><dt>Approved</dt><dd><time dateTime={plan.approvedAt}>{formatInstant(plan.approvedAt)}</time></dd></div>
          <div><dt>Approval hash</dt><dd><code className="st-pl-hash">{plan.approvalHash}</code></dd></div>
        </dl>
        : <>
          <dl className="st-pl-facts">
            <div><dt>Plan revision</dt><dd>{plan.planRevision}</dd></div>
            <div><dt>Brief version</dt><dd><code>{plan.briefVersionId}</code></dd></div>
          </dl>
          <p>{COPY.draftNoHash}</p>
        </>}
    </section>
    <DirectionCards directions={plan.directions} />
    <p className="notice st-pl-disclosure" data-st-disclosure="no-charge">{COPY.approvalNoCharge}</p>
    <CapabilityNotice status={screen.status} />
    <Recovery screen={screen} />
    <SupportCases screen={screen} />
    <ActionBar screen={screen} specs={[{ action: "approve_plan", primary: true }, { action: "inspect_quote", label: "Continue to the offers", primary: true }]} />
  </Shell>;
}

// ---------- ST-06 ----------

function CapabilityList({ status }: Readonly<{ status: Status | null }>) {
  const caps = status?.capabilities;
  if (!caps) return null;
  const rows: readonly (readonly [string, keyof typeof CAPABILITY_WORDS])[] = [
    ["Concept creation", caps.concept], ["Qualified Standard final", caps.qualifiedStandardFinal], ["Qualified Premium final", caps.qualifiedPremiumFinal],
    ["Digital art export", caps.digitalArtExportLicensed], ["Garment production", caps.garmentProductionQualified],
  ];
  return <section className="st-pl-caps" aria-label="What is available" data-st-region={caps.region}>
    <h3 className="meta">What is available in your region ({caps.region})</h3>
    <dl className="st-pl-facts">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{CAPABILITY_WORDS[value]}</dd></div>)}</dl>
    <p className="meta">Each line is separate. Availability of one is not a promise of another, and a physical garment is not guaranteed.</p>
  </section>;
}

function OfferChoice({ screen, uid }: Readonly<{ screen: ScreenOf<"ST-06">; uid: string }>) {
  const promo = screen.promo, allowsPromo = screen.availableActions.includes("authorize_promo"), claimable = allowsPromo && promo.state === "eligible";
  const directions = directionsOf(screen.status), reasonId = `st-pl-reason-${uid}`;
  return <Shell screen={screen} uid={uid} title="Choose how to start" lead="Two separate offers. You can take the free preview, skip it, or go straight to the paid package."
    live={`Free preview: ${PROMO_WORDS[promo.state].toLowerCase()}.`}>
    <div className="st-pl-offers">
      <article className="st-pl-offer" aria-label="Optional free preview" data-st-offer="promo">
        <p className="meta">Optional · one preview</p>
        <h3 className="display d4">1 free preview</h3>
        <p><strong>{PROMO_WORDS[promo.state]}.</strong> {promo.explanatoryText}</p>
        <p>{COPY.promoZero}</p>
        {allowsPromo && directions.length ? <fieldset className="st-pl-pick">
          <legend>Choose the direction for your one preview</legend>
          {directions.map((direction, index) => <label key={direction.directionId} className="st-pl-choice">
            <input type="radio" name={`st-pl-promo-${uid}`} value={direction.directionId} defaultChecked={promo.chosenDirectionId === direction.directionId} data-st-field="promo-direction" />
            <span>Direction {index + 1}: {direction.title}</span>
          </label>)}
        </fieldset> : null}
        {claimable ? null : <p id={reasonId} className="st-pl-reason">{allowsPromo || promo.state !== "eligible" ? promo.explanatoryText : COPY.promoNotClaimable}</p>}
        <Action action="authorize_promo" label={ACTION_LABELS.authorize_promo} primary={false} {...(claimable ? {} : { disabledBy: reasonId })} />
      </article>
      <article className="st-pl-offer" aria-label="Paid package" data-st-offer="package">
        <p className="meta">Paid package</p>
        <h3 className="display d4">3 new concepts + up to 2 refinements</h3>
        <p>{COPY.packageOutputs}</p>
        <ul className="st-pl-counts">
          <li><strong>3</strong> new concepts</li>
          <li><strong>Up to 2</strong> included refinements</li>
          <li><strong>0</strong> final renders included</li>
        </ul>
        <p>{COPY.finalSeparate}</p>
        <p className="meta">Credits are shown with the quote on the next screen.</p>
      </article>
    </div>
    <section className="st-pl-disclosures" aria-label="Offer disclosures">
      <h3 className="meta">Before you choose</h3>
      <ul>{screen.offerDisclosures.map(line => <li key={line}>{line}</li>)}</ul>
      <p>{COPY.promoNoOffset}</p>
    </section>
    <CapabilityList status={screen.status} />
    <CapabilityNotice status={screen.status} />
    <SimulationTerms />
    <Recovery screen={screen} />
    <SupportCases screen={screen} />
    <ActionBar screen={screen} specs={[{ action: "inspect_quote", label: "Continue to the package quote", primary: true }]} placed={["authorize_promo"]} />
  </Shell>;
}

// ---------- ST-07 ----------

function receiptLine(receipt: Operation["receipt"]): string {
  switch (receipt.kind) {
    case "not_authorized": return "No credits were authorized.";
    case "reserved": return `Reserved ${units(receipt.heldUnits)}. Settled 0.`;
    case "settled": return `Settled ${units(receipt.settledUnits)}.`;
    case "released": return `Released ${units(receipt.releasedUnits)}. Nothing was charged.`;
    case "under_review": return `Held for review: ${units(receipt.heldUnits)}. Case ${receipt.caseId}.`;
  }
}

function PromoReview({ screen, uid }: Readonly<{ screen: ScreenOf<"ST-07">; uid: string }>) {
  const operation = screen.promoOperation, delivered = operation?.state === "delivered";
  const preview = screen.history.find(item => item.kind === "promo_preview" && item.previewUrl);
  const caseId = operation && "caseId" in operation ? operation.caseId : null;
  return <Shell screen={screen} uid={uid} title={operation ? OPERATION_WORDS[operation.state] : "Your free preview"}
    lead="This is a preview, not a final print file."
    live={operation ? `${OPERATION_WORDS[operation.state]}.` : "No preview has been started."}>
    {operation ? <section className="st-pl-op" aria-label="Preview status" data-st-state={operation.state} {...(delivered ? { "data-st-delivered": "true" } : {})}>
      <dl className="st-pl-facts">
        <div><dt>Operation</dt><dd><code>{operation.operationId}</code></dd></div>
        <div><dt>Status</dt><dd>{OPERATION_WORDS[operation.state]}</dd></div>
        {operation.state === "delivered" ? <div><dt>Saved version</dt><dd><code>{operation.persistedVersionId}</code></dd></div> : null}
        {"receiptId" in operation.receipt ? <div><dt>Receipt</dt><dd><code>{operation.receipt.receiptId}</code></dd></div> : null}
        <div><dt>Credits</dt><dd>{receiptLine(operation.receipt)}</dd></div>
        {caseId ? <div><dt>Case</dt><dd><code>{caseId}</code></dd></div> : null}
      </dl>
      {delivered
        ? <figure className="st-pl-preview">
          {preview?.previewUrl
            ? <img src={preview.previewUrl} alt="Sample preview. House art stands in; nothing was generated." width={600} height={800} />
            : <div className="st-pl-frame" aria-hidden="true" />}
          <figcaption>Preview, not a final print file. House art stands in for the saved image in this simulation.</figcaption>
        </figure>
        : null}
    </section> : <p className="notice st-pl-empty">No preview has been started for this project.</p>}
    <ul className="st-pl-disclosures">
      <li>{COPY.promoZero}</li>
      <li>{COPY.promoNoOffset}</li>
      <li>{COPY.promoNeverTwice}</li>
    </ul>
    <Recovery screen={screen} />
    <SupportCases screen={screen} />
    <SimulationTerms />
    <ActionBar screen={screen} specs={[{ action: "inspect_quote", label: "Continue to the package quote", primary: true }, { action: "open_support", label: "Ask for support", primary: false }]} />
  </Shell>;
}

// ---------- ST-08 ----------

function Wallet({ quote }: Readonly<{ quote: Quote }>) {
  const { wallet } = quote, covers = wallet.availableUnits >= quote.maxHoldUnits;
  return <section className="st-pl-wallet" aria-label="Wallet before and after" data-st-wallet={covers ? "covers" : "short"}>
    <h3 className="meta">Your wallet <SampleAmount /></h3>
    <dl className="st-pl-facts">
      <div><dt>Available now</dt><dd>{units(wallet.availableUnits)}</dd></div>
      <div><dt>Reserved</dt><dd>{units(wallet.reservedUnits)}</dd></div>
      <div><dt>Held for review</dt><dd>{units(wallet.heldForReviewUnits)}</dd></div>
      <div><dt>Available after you authorize</dt><dd>{covers ? units(wallet.availableUnits - quote.maxHoldUnits) : "Not enough to authorize"}</dd></div>
    </dl>
    <p className="meta">{STUDIO_MOCK_FRAME.amount}</p>
  </section>;
}

function Downstream({ quote }: Readonly<{ quote: Quote }>) {
  const eligibility = quote.downstreamEligibility;
  return <section className="st-pl-uses" aria-label="Downstream uses" data-st-region={eligibility.region}>
    <h3 className="meta">Where the result could be used · region {eligibility.region}</h3>
    <ul>{eligibility.uses.map(use => <li key={use.kind} data-st-use={use.kind} data-st-use-status={use.status}>
      <h4>{USE_LABELS[use.kind]}: {USE_STATUS_WORDS[use.status]}</h4>
      <p className="meta">Rights: {RIGHTS_WORDS[use.rightsDecision]} · Region {use.region}</p>
      <p>{use.humanSummary}</p>
      {use.restrictions.length ? <ul className="st-pl-risks">{use.restrictions.map(item => <li key={item}>{item}</li>)}</ul> : null}
      {use.exclusionReasonCodes.length ? <p className="meta">{use.exclusionReasonCodes.map(useReasonText).join(" ")}</p> : null}
    </li>)}</ul>
  </section>;
}

function Terms({ quote }: Readonly<{ quote: Quote }>) {
  const terms = quote.paidTerms;
  const rows: readonly (readonly [string, string | null])[] = [
    ["Consent", terms.customerConsentTermsVersion], ["Expiry", terms.expiryTermsVersion], ["Partial remedy", terms.partialRemedyTermsVersion],
    ["Rights notice", terms.rightsNoticeVersion], ["Quality remedy", terms.qualityRemedyTermsVersion], ["Refinement closure", terms.refinementClosureNoticeVersion],
  ];
  return <section className="st-pl-terms-block" aria-label="Terms" data-st-terms="true">
    <h3 className="meta">Terms this quote refers to</h3>
    <dl className="st-pl-facts">{rows.map(([label, version]) => <div key={label}><dt>{label}</dt><dd>{version ? <code>{version}</code> : "Not applicable"}</dd></div>)}</dl>
    <SimulationTerms />
  </section>;
}

function ConceptQuote({ screen, uid }: Readonly<{ screen: ScreenOf<"ST-08">; uid: string }>) {
  const quote = screen.quote, reasonId = `st-pl-reason-${uid}`;
  if (!quote) {
    return <Shell screen={screen} uid={uid} title="Package quote" live="No quote is offered right now." lead={COPY.noQuote}>
      <CapabilityNotice status={screen.status} />
      <Recovery screen={screen} />
      <SupportCases screen={screen} />
      <ActionBar screen={screen} specs={[{ action: "open_support", primary: true }]} />
    </Shell>;
  }
  const directions = directionsOf(screen.status), hint = quote.authorizationHint;
  const allowsAuthorize = screen.availableActions.includes("authorize_bundle"), canAuthorize = allowsAuthorize && hint.canAuthorize;
  const reasons = hint.reasonCodes.length ? hint.reasonCodes.map(errorText) : [allowsAuthorize ? COPY.genericError : COPY.authorizeUnavailable];
  const short = hint.reasonCodes.includes("INSUFFICIENT_CREDITS");
  return <Shell screen={screen} uid={uid} title="Package quote and consent" lead={COPY.packageOutputs}
    live={canAuthorize ? "Quote ready. Nothing is reserved until you authorize." : "Quote shown. Authorization is not available."}>
    <section className="st-pl-quote" aria-label="Quote" data-st-quote={quote.quoteId}>
      <dl className="st-pl-facts">
        <div><dt>Quoted total <SampleAmount /></dt><dd className="st-pl-figure">{units(quote.creditsQuoted)}</dd></div>
        <div><dt>Most that is held <SampleAmount /></dt><dd className="st-pl-figure">{units(quote.maxHoldUnits)}</dd></div>
        <div><dt>Quote expires</dt><dd><time dateTime={quote.expiresAt}>{formatInstant(quote.expiresAt)}</time></dd></div>
        <div><dt>Quote</dt><dd><code>{quote.quoteVersionId}</code></dd></div>
      </dl>
      <p>{COPY.reserveNote}</p>
    </section>
    <Wallet quote={quote} />
    <section className="st-pl-included" aria-label="What is included and excluded">
      <div>
        <h3 className="meta">Included</h3>
        <ul>{quote.included.map(code => <li key={code}>{componentLabel(code)}</li>)}</ul>
        <ol className="st-pl-slots" aria-label="Your three directions">{quote.directionIds.map((id, index) => <li key={id}>Concept {index + 1}: {directions.find(direction => direction.directionId === id)?.title ?? `Direction ${index + 1}`}</li>)}</ol>
        <p className="meta">Refinements (up to {quote.includedRefinements}) are used only when you ask.</p>
      </div>
      <div>
        <h3 className="meta">Not included</h3>
        <ul>{quote.excluded.map(code => <li key={code}>{componentLabel(code)}</li>)}</ul>
        <p>{COPY.finalSeparate}</p>
      </div>
    </section>
    <Downstream quote={quote} />
    <Terms quote={quote} />
    <section className="st-pl-consent" aria-label="Consent" data-st-consent={quote.consentTextVersion}>
      <label className="st-pl-choice"><input type="checkbox" required data-st-field="consent" aria-describedby={reasonId} /><span>{COPY.consent}</span></label>
      <div id={reasonId} className="st-pl-reason" data-st-can-authorize={canAuthorize ? "true" : "false"}>
        {canAuthorize ? <p>{COPY.viewNotGuarantee}</p> : <><p className="meta">Authorization is off for these reasons:</p><ul>{reasons.map(reason => <li key={reason}>{reason}</li>)}</ul></>}
        {short ? <p>{COPY.topUp}</p> : null}
      </div>
    </section>
    <CapabilityNotice status={screen.status} />
    <Recovery screen={screen} />
    <SupportCases screen={screen} />
    <ActionBar screen={screen} specs={[{ action: "authorize_bundle", primary: true }, { action: "inspect_quote", label: "Check the quote again", primary: false }, { action: "open_support", primary: false }]}
      extra={allowsAuthorize ? null : <Action action="authorize_bundle" label={ACTION_LABELS.authorize_bundle} primary disabledBy={reasonId} />} />
  </Shell>;
}

// ---------- entry points ----------

/** A neutral placeholder while a projection loads. It is `aria-busy`, shows no percentage and no progress claim. */
export function PlanningSkeleton() {
  return <section className="st-pl st-pl-skeleton" aria-busy="true" aria-label="Loading this step" data-st-skeleton="planning">
    <p className="meta" role="status">Loading this step. Nothing has changed.</p>
    <div className="st-pl-bar" aria-hidden="true" /><div className="st-pl-bar" aria-hidden="true" />
  </section>;
}

export function PlanningScreen({ screen }: StudioScreenProps) {
  const uid = digest(screen);
  switch (screen.screenId) {
    case "ST-04": return <DirectorPlanning screen={screen} uid={uid} />;
    case "ST-05": return <DirectorReview screen={screen} uid={uid} />;
    case "ST-06": return <OfferChoice screen={screen} uid={uid} />;
    case "ST-07": return <PromoReview screen={screen} uid={uid} />;
    case "ST-08": return <ConceptQuote screen={screen} uid={uid} />;
    default: return <section className="notice st-pl-unsupported" data-st-unsupported={screen.screenId} aria-label={`${screen.screenId} is not a planning screen`}>
      <p>{screen.screenId} is not part of the planning group.</p>
    </section>;
  }
}
