/** @jsxRuntime automatic */
/** @jsxImportSource react */
// M6a SM4: UI group A, ST-00 to ST-03 (entry, Guide Me, Create Freely, brief review and sign-in boundary). Presentational: one parsed public
// projection in, markup out, per doc 21. The export name is the contract the registry keeps (`EntryScreen`).
//
// What this file does NOT do, on purpose (ADR-0026, section "Test hooks"):
//  - it imports no stylesheet (the route that mounts it does) and holds no client script, so a screen renders in Node for unit tests;
//  - it posts nothing: the production CSP has `form-action 'none'` and the smoke check refuses the global fetch function in source files,
//    so there is no `<form>`, no `fetch` and no handler here. Controls are links to the fixture routes or disabled buttons with a reason.
//    SM8 wires the real actions through the reviewed mock client files;
//  - it shows no money, no percentage and no timer. Every instant and limit comes from the fixture, and a missing one is said to be unset.
//
// Brand: role variables only (see entry.css). The brand content seam holds no Studio entry keys today, so the headings and the sample
// choices below are fixed neutral wording, identical for every brand. A brand-set wording would be a brand-lane edit (plan, section 11).
import type { StudioScreenV1 } from "@vynvori/contracts";
import type { StudioScreenProps } from "../types";

type EntryScreenV1 = Extract<StudioScreenV1, { screenId: "ST-00" | "ST-01" | "ST-02" | "ST-03" }>;
type BriefDisplay = NonNullable<Extract<StudioScreenV1, { screenId: "ST-01" }>["brief"]>;
export type EntryScreenProps = StudioScreenProps & Readonly<{
  /** Where "Visit the shop" goes. The brand owns that path, so the mounting page passes it; without it the link is left out. */
  shopHref?: string | undefined;
}>;

/** The fixture routes the entry screens link to. Until SM8 wires the project routes, "next" is the fixture gallery of the next screen. */
export const ENTRY_LINKS = Object.freeze({
  studio: "/studio", guide: "/studio/guide", free: "/studio/free", brief: "/studio/brief/mock-draft-1", planning: "/studio/fixtures/ST-04", byo: "/customize",
});

/** Fixed wording for these four screens. Spec-bound statements are not brand copy, so no content key reaches them. */
export const ENTRY_COPY = Object.freeze({
  eyebrow: "AI Design Studio · idea to wear",
  noCredits: "No credits are used while you draft or review a brief.",
  freePreview: "Whether a free preview is open to you is checked when you sign in. It is not a promise.",
  notStored: "Simulation: nothing you enter on this screen is stored. The next screen shows a sample brief.",
  rights: "Simulation: rights and content wording is a placeholder and terms are not approved.",
  rightsCheck: "I have the right to use my words and any reference I add.",
  guestExpiry: "Guest drafts expire. The expiry time is not set in this simulation.",
  directorNote: "Next, three creative directions are prepared for you to review. That planning step uses no credits, and nothing is generated until you agree to a quote.",
  identityWhy: "Signing in ties this brief to one verified account so only that account can open it. It does not use your free preview and it costs nothing.",
  uploadUnavailable: "Reference uploads are not available in this simulation.",
});

/** Customer wording for the error codes these screens can carry. Any other code falls back to the neutral line. */
const ERROR_COPY: Readonly<Record<string, string>> = Object.freeze({
  AUTH_REQUIRED: "Sign in to continue. Your brief is kept and nothing has been used.",
  SSO_BRIDGE_UNAVAILABLE: "Sign-in is unavailable right now. Your brief is kept, nothing has been used, and you can try again later.",
  DRAFT_EXPIRED: "This guest draft has expired. Start a new brief. Nothing was charged.",
  CLAIM_CONFLICT: "This draft was already claimed by another sign-in and cannot be moved to this one. Start a new brief.",
  PLAN_STALE: "This brief changed since you opened it. Reload to see the current version before you edit.",
  TERMS_NOT_APPROVED: "These terms are not approved yet, so this step stays closed.",
});
const FALLBACK_ERROR = "This step is unavailable right now. Your brief is kept and nothing has been used.";
/** Codes that close the primary action on the brief review screen. */
const BLOCKING_CODES: readonly string[] = ["SSO_BRIDGE_UNAVAILABLE", "DRAFT_EXPIRED", "CLAIM_CONFLICT", "PLAN_STALE", "TERMS_NOT_APPROVED"];

const CLAIM_COPY: Readonly<Record<Extract<StudioScreenV1, { screenId: "ST-03" }>["guestClaimStatus"], Readonly<{ label: string; body: string; blocked: boolean }>>> = Object.freeze({
  guest: { label: "Guest draft", body: "You are drafting as a guest. Sign in to carry this brief into planning.", blocked: false },
  sign_in_required: { label: "Sign-in needed", body: "Sign in to carry this brief into planning. Your draft is kept.", blocked: false },
  claim_pending: { label: "Moving your draft", body: "Your draft is being moved to your account. This can take a moment. Do not start another brief.", blocked: true },
  claimed: { label: "On your account", body: "This brief is on your verified account.", blocked: false },
  expired: { label: "Draft expired", body: "This guest draft has expired and cannot be moved to an account.", blocked: true },
  conflict: { label: "Already claimed", body: "Another sign-in already claimed this draft. It cannot be transferred.", blocked: true },
});

const SAMPLE_AESTHETICS = Object.freeze(["Geometric", "Typographic", "Illustrative", "Collage", "Minimal"]);
const SAMPLE_PALETTES = Object.freeze(["Black and ivory", "One bright accent", "Soft neutrals", "High contrast", "Earth tones"]);
const GUIDE_STEPS = Object.freeze(["Niche", "Aesthetic", "Palette", "Motif", "Exact text", "Reference mood", "Restrictions and rights"] as const);

/** A short deterministic suffix so two renders of different screens on one page (the fixture gallery) never share an element id. */
function idFor(screen: EntryScreenV1): string {
  let hash = 5381;
  for (const char of JSON.stringify(screen)) hash = ((hash * 33) ^ char.codePointAt(0)!) >>> 0;
  return `st-${screen.screenId.toLowerCase()}-${hash.toString(36)}`;
}

const linkClass = (variant: "primary" | "outline") => `button ${variant === "primary" ? "button-primary" : "button-outline"}`;
const modeLabel = (mode: "guided" | "free") => mode === "guided" ? "Guide Me" : "Create Freely";
const lines = (items: readonly string[]) => items.join("\n");

function ErrorNotice({ id, code }: Readonly<{ id: string; code: string | null }>) {
  if (code === null) return null;
  return <div className="notice st-entry-error" id={id} role="alert" data-error-code={code}>
    <p className="meta">Needs attention</p>
    <p>{ERROR_COPY[code] ?? FALLBACK_ERROR}</p>
  </div>;
}

function CapabilityNote({ screen }: Readonly<{ screen: EntryScreenV1 }>) {
  const concept = screen.status?.capabilities.concept;
  if (concept === undefined || concept === "available") return null;
  return <p className="notice st-entry-capability" data-capability="concept">Creating concepts is {concept === "under_review" ? "under review" : "unavailable"} right now. You can still write and save a brief, and nothing is used.</p>;
}

// ---------- ST-00 ----------

function Entry({ screen, id, shopHref }: Readonly<{ screen: Extract<EntryScreenV1, { screenId: "ST-00" }>; id: string; shopHref: string | undefined }>) {
  const modes = [
    { key: "guide_me", title: "Guide Me", kicker: "01 · Guided", body: "A visual brief, one considered choice at a time. Good when you know the feeling, not the picture.", href: ENTRY_LINKS.guide },
    { key: "create_freely", title: "Create Freely", kicker: "02 · Freeform", body: "Your words and your references. An open beginning.", href: ENTRY_LINKS.free },
  ] as const;
  return <section className="st-entry st-entry-start" data-st-screen="ST-00" aria-labelledby={`${id}-h`}>
    <header className="st-entry-head">
      <p className="meta">{ENTRY_COPY.eyebrow}</p>
      <h1 className="display d2" id={`${id}-h`}>Start with an idea</h1>
      <p className="lede">No art yet? Describe it, or answer a few considered questions. You review three directions before anything is made.</p>
      <p className="notice" id={`${id}-note`}>{ENTRY_COPY.noCredits} {ENTRY_COPY.freePreview}</p>
      <ErrorNotice id={`${id}-err`} code={screen.errorCode} />
      <CapabilityNote screen={screen} />
    </header>
    <ul className="st-entry-modes" aria-label="Ways to start a brief">
      {modes.map(mode => <li key={mode.key} className="st-entry-mode" data-mode={mode.key}>
        <p className="meta">{mode.kicker}</p>
        <h2 className="display d3" id={`${id}-${mode.key}`}>{mode.title}</h2>
        <p>{mode.body}</p>
        <a className={linkClass("primary")} href={mode.href} data-nav={mode.key} aria-describedby={`${id}-note`}>Start with {mode.title}</a>
      </li>)}
    </ul>
    <section className="st-entry-how" aria-labelledby={`${id}-how`}>
      <h2 className="meta" id={`${id}-how`}>What happens next</h2>
      <ol>
        <li><strong>Write a brief.</strong> Guide Me or Create Freely, as you prefer.</li>
        <li><strong>Review three directions.</strong> Planning is a bounded step and uses no credits.</li>
        <li><strong>Decide what happens next.</strong> A quote and your confirmation come before anything paid.</li>
      </ol>
    </section>
    <div className="st-entry-byo">
      <p className="meta">Already have art?</p>
      <a className={linkClass("outline")} href={screen.byoLink} data-nav="byo">Bring your own art</a>
      {shopHref ? <a className="text-link" href={shopHref} data-nav="shop">Visit the shop</a> : null}
    </div>
  </section>;
}

// ---------- ST-01 and ST-02 ----------

function DraftStatus({ brief, id }: Readonly<{ brief: BriefDisplay | null; id: string }>) {
  return <section className="st-entry-draft" aria-labelledby={`${id}-draft`}>
    <h2 className="meta" id={`${id}-draft`}>Draft</h2>
    {brief
      ? <>
        <p><strong>Saved, revision {brief.revision}.</strong> {brief.summary}</p>
        <dl className="st-entry-facts">
          <div><dt>Exact text</dt><dd>{brief.exactText.length ? brief.exactText.join(" · ") : "None"}</dd></div>
          <div><dt>References</dt><dd>{brief.referenceCount}</dd></div>
          <div><dt>Rights confirmed</dt><dd>{brief.rightsAcknowledged ? "Yes" : "Not yet"}</dd></div>
        </dl>
      </>
      : <p>Nothing is saved yet. Your first choice starts the draft.</p>}
    <p>{ENTRY_COPY.noCredits}</p>
    <p>{ENTRY_COPY.guestExpiry}</p>
  </section>;
}

function RightsField({ id, brief }: Readonly<{ id: string; brief: BriefDisplay | null }>) {
  return <div className="st-entry-field st-entry-check">
    <label><input type="checkbox" name="rightsAcknowledged" defaultChecked={brief?.rightsAcknowledged === true} aria-required="true" aria-describedby={`${id}-rights`} /> <span>{ENTRY_COPY.rightsCheck}</span></label>
    <p className="meta" id={`${id}-rights`}>{ENTRY_COPY.rights}</p>
  </div>;
}

function Guided({ screen, id }: Readonly<{ screen: Extract<EntryScreenV1, { screenId: "ST-01" }>; id: string }>) {
  const brief = screen.brief, step = (n: number) => `${id}-step-${n}`;
  const nav = (n: number) => <p className="st-entry-stepnav">
    {n > 1 ? <a className="text-link" href={`#${step(n - 1)}`} data-nav="previous-step">Previous: {GUIDE_STEPS[n - 2]}</a> : null}
    {n < GUIDE_STEPS.length ? <a className="text-link" href={`#${step(n + 1)}`} data-nav="next-step">Next: {GUIDE_STEPS[n]}</a> : null}
  </p>;
  const legend = (n: number) => <legend><span className="meta">Step {n} of {GUIDE_STEPS.length}</span> <span className="st-entry-legend">{GUIDE_STEPS[n - 1]}</span></legend>;
  return <section className="st-entry st-entry-guided" data-st-screen="ST-01" aria-labelledby={`${id}-h`}>
    <header className="st-entry-head">
      <p className="meta">{ENTRY_COPY.eyebrow} · Guide Me</p>
      <h1 className="display d3" id={`${id}-h`}>Guide Me</h1>
      <p className="lede">One considered choice at a time. Nothing is generated while you answer.</p>
      <p className="notice" id={`${id}-note`}>{ENTRY_COPY.notStored}</p>
      <ErrorNotice id={`${id}-err`} code={screen.errorCode} />
      <CapabilityNote screen={screen} />
    </header>
    <DraftStatus brief={brief} id={id} />
    <nav className="st-entry-index" aria-label="Guide Me steps"><ol>
      {GUIDE_STEPS.map((title, index) => <li key={title}><a href={`#${step(index + 1)}`} data-nav="step">{title}</a></li>)}
    </ol></nav>
    <ol className="st-entry-steps">
      <li id={step(1)}><fieldset>{legend(1)}
        <div className="st-entry-field"><label htmlFor={`${id}-niche`}>What is it for?</label>
          <input id={`${id}-niche`} name="niche" type="text" maxLength={80} autoComplete="off" aria-describedby={`${id}-niche-h`} />
          <p className="meta" id={`${id}-niche-h`}>A subject, a scene or a community, in a few words.</p></div>
        {nav(1)}</fieldset></li>
      <li id={step(2)}><fieldset>{legend(2)}
        <p className="meta">Sample choices</p>
        <div className="st-entry-choices">{SAMPLE_AESTHETICS.map(label => <label key={label} className="st-entry-choice"><input type="radio" name="aesthetic" value={label} /> <span>{label}</span></label>)}</div>
        {nav(2)}</fieldset></li>
      <li id={step(3)}><fieldset>{legend(3)}
        <p className="meta">Sample choices, up to six</p>
        <div className="st-entry-choices">{SAMPLE_PALETTES.map(label => <label key={label} className="st-entry-choice"><input type="checkbox" name="palette" value={label} /> <span>{label}</span></label>)}</div>
        {nav(3)}</fieldset></li>
      <li id={step(4)}><fieldset>{legend(4)}
        <div className="st-entry-field"><label htmlFor={`${id}-motif`}>The main shape or subject</label>
          <input id={`${id}-motif`} name="motif" type="text" maxLength={120} autoComplete="off" /></div>
        {nav(4)}</fieldset></li>
      <li id={step(5)}><fieldset>{legend(5)}
        <div className="st-entry-field"><label htmlFor={`${id}-text`}>Words that must appear exactly as written</label>
          <textarea id={`${id}-text`} name="exactText" rows={3} maxLength={485} defaultValue={lines(brief?.exactText ?? [])} aria-describedby={`${id}-text-h`} />
          <p className="meta" id={`${id}-text-h`}>Optional. One phrase per line, up to 6 lines of 80 characters.</p></div>
        {nav(5)}</fieldset></li>
      <li id={step(6)}><fieldset>{legend(6)}
        <div className="st-entry-field"><label htmlFor={`${id}-mood`}>A mood or reference, in words</label>
          <input id={`${id}-mood`} name="referenceMood" type="text" maxLength={200} autoComplete="off" aria-describedby={`${id}-mood-h`} />
          <p className="meta" id={`${id}-mood-h`}>Optional. {ENTRY_COPY.uploadUnavailable}</p></div>
        <button type="button" className={linkClass("outline")} disabled aria-describedby={`${id}-mood-h`}>Attach a reference</button>
        {nav(6)}</fieldset></li>
      <li id={step(7)}><fieldset>{legend(7)}
        <div className="st-entry-field"><label htmlFor={`${id}-restrict`}>Anything to leave out</label>
          <textarea id={`${id}-restrict`} name="restrictions" rows={3} maxLength={967} aria-describedby={`${id}-restrict-h`} />
          <p className="meta" id={`${id}-restrict-h`}>Optional. One item per line, up to 8 lines of 120 characters.</p></div>
        <RightsField id={id} brief={brief} />
        {nav(7)}</fieldset></li>
    </ol>
    <div className="st-entry-actions">
      <a className={linkClass("outline")} href={ENTRY_LINKS.studio} data-nav="back">Back to the Studio</a>
      <a className={linkClass("outline")} href={ENTRY_LINKS.free} data-nav="switch-mode">Switch to Create Freely</a>
      <a className={linkClass("primary")} href={ENTRY_LINKS.brief} data-nav="review-brief" aria-describedby={`${id}-note`}>Review brief</a>
    </div>
  </section>;
}

function Free({ screen, id }: Readonly<{ screen: Extract<EntryScreenV1, { screenId: "ST-02" }>; id: string }>) {
  const brief = screen.brief;
  return <section className="st-entry st-entry-free" data-st-screen="ST-02" aria-labelledby={`${id}-h`}>
    <header className="st-entry-head">
      <p className="meta">{ENTRY_COPY.eyebrow} · Create Freely</p>
      <h1 className="display d3" id={`${id}-h`}>Create Freely</h1>
      <p className="lede">Describe what you want in your own words. This writes a brief. It does not generate artwork.</p>
      <p className="notice" id={`${id}-note`}>{ENTRY_COPY.notStored}</p>
      <ErrorNotice id={`${id}-err`} code={screen.errorCode} />
      <CapabilityNote screen={screen} />
    </header>
    <DraftStatus brief={brief} id={id} />
    <div className="st-entry-fields">
      <div className="st-entry-field"><label htmlFor={`${id}-prompt`}>Your idea</label>
        <textarea id={`${id}-prompt`} name="prompt" rows={7} maxLength={1200} aria-required="true" aria-describedby={`${id}-prompt-h`} />
        <p className="meta" id={`${id}-prompt-h`}>Required. Up to 1,200 characters.</p></div>
      <div className="st-entry-field"><label htmlFor={`${id}-text`}>Words that must appear exactly as written</label>
        <textarea id={`${id}-text`} name="exactText" rows={2} maxLength={485} defaultValue={lines(brief?.exactText ?? [])} aria-describedby={`${id}-text-h`} />
        <p className="meta" id={`${id}-text-h`}>Optional. One phrase per line, up to 6 lines of 80 characters.</p></div>
      <div className="st-entry-field"><label htmlFor={`${id}-ref`}>A reference, in words</label>
        <input id={`${id}-ref`} name="referenceNote" type="text" maxLength={200} autoComplete="off" aria-describedby={`${id}-ref-h`} />
        <p className="meta" id={`${id}-ref-h`}>Optional. {ENTRY_COPY.uploadUnavailable}</p></div>
      <button type="button" className={linkClass("outline")} disabled aria-describedby={`${id}-ref-h`}>Attach a reference</button>
      <div className="st-entry-field"><label htmlFor={`${id}-restrict`}>Anything to leave out</label>
        <textarea id={`${id}-restrict`} name="restrictions" rows={2} maxLength={967} aria-describedby={`${id}-restrict-h`} />
        <p className="meta" id={`${id}-restrict-h`}>Optional. One item per line, up to 8 lines of 120 characters.</p></div>
      <RightsField id={id} brief={brief} />
    </div>
    <section className="st-entry-preview" aria-labelledby={`${id}-preview`}>
      <h2 className="meta" id={`${id}-preview`}>Your brief, as it will be read</h2>
      {brief ? <p>{brief.summary}</p> : <p>Your brief appears here once you continue. Nothing is generated.</p>}
      <p>Switching to Guide Me keeps what you have written as your brief.</p>
    </section>
    <div className="st-entry-actions">
      <a className={linkClass("outline")} href={ENTRY_LINKS.studio} data-nav="back">Back to the Studio</a>
      <a className={linkClass("outline")} href={ENTRY_LINKS.guide} data-nav="switch-mode">Switch to Guide Me</a>
      <a className={linkClass("primary")} href={ENTRY_LINKS.brief} data-nav="review-brief" aria-describedby={`${id}-note`}>Review brief</a>
    </div>
  </section>;
}

// ---------- ST-03 ----------

function BriefReview({ screen, id }: Readonly<{ screen: Extract<EntryScreenV1, { screenId: "ST-03" }>; id: string }>) {
  const { brief, guestClaimStatus } = screen, claim = CLAIM_COPY[guestClaimStatus], resume = screen.availableActions.includes("resume");
  const blocked = claim.blocked || (screen.errorCode !== null && BLOCKING_CODES.includes(screen.errorCode));
  const reason = claim.blocked ? claim.body : screen.errorCode !== null && BLOCKING_CODES.includes(screen.errorCode) ? ERROR_COPY[screen.errorCode] : null;
  const editHref = brief.entryMode === "guided" ? ENTRY_LINKS.guide : ENTRY_LINKS.free;
  const label = guestClaimStatus === "claimed" ? "Continue to planning" : "Sign in and continue to planning";
  return <section className="st-entry st-entry-review" data-st-screen="ST-03" data-claim-status={guestClaimStatus} aria-labelledby={`${id}-h`}>
    <header className="st-entry-head">
      <p className="meta">{ENTRY_COPY.eyebrow} · Review</p>
      <h1 className="display d3" id={`${id}-h`}>Review your brief</h1>
      <p className="lede">Check the brief below. {ENTRY_COPY.noCredits}</p>
      <ErrorNotice id={`${id}-err`} code={screen.errorCode} />
    </header>
    <section className="st-entry-brief" aria-labelledby={`${id}-brief`}>
      <h2 className="meta" id={`${id}-brief`}>Your brief · {modeLabel(brief.entryMode)} · revision {brief.revision}</h2>
      <p>{brief.summary}</p>
      <dl className="st-entry-facts">
        <div><dt>Exact text</dt><dd>{brief.exactText.length ? brief.exactText.join(" · ") : "None"}</dd></div>
        <div><dt>References</dt><dd>{brief.referenceCount}</dd></div>
        <div><dt>Rights confirmed</dt><dd>{brief.rightsAcknowledged ? "Yes" : "Not yet. Confirm the rights box when you edit."}</dd></div>
      </dl>
      <p className="meta">{ENTRY_COPY.rights}</p>
    </section>
    <section className="st-entry-claim" aria-labelledby={`${id}-claim`}>
      <h2 className="meta" id={`${id}-claim`}>Sign-in</h2>
      <p><strong>{claim.label}.</strong> {claim.body}</p>
      <p>{ENTRY_COPY.identityWhy}</p>
      {guestClaimStatus === "guest" || guestClaimStatus === "sign_in_required" ? <p>{ENTRY_COPY.guestExpiry}</p> : null}
      <p>{ENTRY_COPY.directorNote}</p>
    </section>
    <div className="st-entry-actions">
      <a className={linkClass("outline")} href={editHref} data-nav="edit-brief">Edit brief</a>
      {blocked ? <a className={linkClass("outline")} href={ENTRY_LINKS.studio} data-nav="start-new">Start a new brief</a> : null}
      {resume
        ? blocked
          ? <button type="button" className={linkClass("primary")} disabled data-action="resume" aria-describedby={`${id}-why`}>{label}</button>
          : <a className={linkClass("primary")} href={ENTRY_LINKS.planning} data-action="resume">{label}</a>
        : null}
    </div>
    {resume && blocked && reason ? <p className="meta" id={`${id}-why`}>{reason}</p> : null}
    {guestClaimStatus === "guest" || guestClaimStatus === "sign_in_required" ? <p className="meta">Simulation: sign-in is simulated here and no account exists.</p> : null}
  </section>;
}

export function EntryScreen({ screen, shopHref }: EntryScreenProps) {
  const entry = screen as StudioScreenV1;
  switch (entry.screenId) {
    case "ST-00": return <Entry screen={entry} id={idFor(entry)} shopHref={shopHref} />;
    case "ST-01": return <Guided screen={entry} id={idFor(entry)} />;
    case "ST-02": return <Free screen={entry} id={idFor(entry)} />;
    case "ST-03": return <BriefReview screen={entry} id={idFor(entry)} />;
    default: return <section className="notice st-entry" data-st-screen-mismatch={entry.screenId} aria-label="Wrong screen group"><p>{entry.screenId} is not an entry screen.</p></section>;
  }
}
