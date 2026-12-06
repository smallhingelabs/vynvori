import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, Fragment, isValidElement, type ReactNode } from "react";
import { StudioScreenV1Schema, type StudioScreenV1 } from "@vynvori/contracts";
import { BRANDS } from "../src/brands";
import { STUDIO_MOCK_FRAME } from "../src/lib/spec-copy";
import { GOLDEN_SCREENS, IDS, SCENARIOS, variantsFor } from "../src/studio/fixtures";
import { screens } from "../src/studio/fixtures/screens";
import { SimulationFrame } from "../src/studio/frame";
import { ENTRY_COPY, ENTRY_LINKS, EntryScreen } from "../src/studio/screens/entry";
import { SCREEN_REGISTRY } from "../src/studio/screens/registry";

// M6a SM4. UI group A, ST-00 to ST-03, rendered from the golden fixtures and every scenario variant. Pure and deterministic: no network, no browser, no
// database. react-dom/server refuses to load under the react-server condition these tests run with, so a small walker expands the element tree and the
// assertions read that tree. Every value is SYNTHETIC. Checks that need a real browser (axe, widths, keyboard) belong to SM8 and are NOT_RUN here.
const web = resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(resolve(web, file), "utf8");
const ENTRY_IDS = ["ST-00", "ST-01", "ST-02", "ST-03"] as const;
type Claim = "guest" | "sign_in_required" | "claim_pending" | "claimed" | "expired" | "conflict";
const CLAIMS: readonly Claim[] = ["guest", "sign_in_required", "claim_pending", "claimed", "expired", "conflict"];
type Brief03 = Extract<StudioScreenV1, { screenId: "ST-03" }>;

type El = Readonly<{ tag: string; props: Record<string, unknown>; kids: readonly Node[] }>;
type Node = El | string;
function expand(node: ReactNode): Node[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(expand);
  if (!isValidElement(node)) return [];
  const { type, props } = node as unknown as { type: unknown; props: Record<string, unknown> };
  if (type === Fragment) return expand(props.children as ReactNode);
  if (typeof type === "function") return expand((type as (p: unknown) => ReactNode)(props));
  return [{ tag: String(type), props, kids: expand(props.children as ReactNode) }];
}
const isEl = (node: Node): node is El => typeof node !== "string";
function all(nodes: readonly Node[], out: El[] = []): El[] { for (const node of nodes) if (isEl(node)) { out.push(node); all(node.kids, out); } return out; }
const text = (node: Node): string => isEl(node) ? node.kids.map(text).join("") : node;
const flat = (nodes: readonly Node[]) => nodes.map(text).join(" ").replace(/\s+/g, " ").trim();
const attr = (el: El, name: string) => el.props[name];
const idsOf = (nodes: readonly Node[]) => all(nodes).map(el => attr(el, "id")).filter((id): id is string => typeof id === "string");
const byTag = (nodes: readonly Node[], ...tags: string[]) => all(nodes).filter(el => tags.includes(el.tag));
const withAttr = (nodes: readonly Node[], name: string) => all(nodes).filter(el => el.props[name] !== undefined);
const nav = (nodes: readonly Node[], key: string) => byTag(nodes, "a").find(el => attr(el, "data-nav") === key)!;

const render = (screen: StudioScreenV1): Node[] => expand(createElement(SimulationFrame, null, createElement(EntryScreen, { screen })));
const bare = (screen: StudioScreenV1, extra: Record<string, unknown> = {}): Node[] => expand(createElement(EntryScreen, { screen, ...extra }));
const brief = (mode: "guided" | "free", over: Partial<{ revision: number; summary: string; exactText: string[]; referenceCount: number; rightsAcknowledged: boolean }> = {}) =>
  ({ briefId: IDS.brief, revision: 1, entryMode: mode, summary: "Sample brief.", exactText: [] as string[], referenceCount: 0, rightsAcknowledged: true, ...over });

const entryScreens = (): { where: string; screen: StudioScreenV1 }[] => [
  ...ENTRY_IDS.map(id => ({ where: `golden ${id}`, screen: GOLDEN_SCREENS[id]! })),
  ...SCENARIOS.flatMap(scenario => scenario.variants.filter(variant => (ENTRY_IDS as readonly string[]).includes(variant.screen.screenId)).map(variant => ({ where: `${scenario.id} / ${variant.label}`, screen: variant.screen }))),
  ...CLAIMS.map(claim => ({ where: `ST-03 claim ${claim}`, screen: screens.briefReview(claim) })),
  { where: "ST-01 resumed brief", screen: screens.guided({ brief: brief("guided", { revision: 3, exactText: ["SAMPLE", "TWO"], referenceCount: 2 }) }) },
  { where: "ST-02 resumed brief", screen: screens.free({ brief: brief("free", { revision: 2, rightsAcknowledged: false }) }) },
  { where: "ST-00 with an error", screen: screens.entry({ errorCode: "TERMS_NOT_APPROVED" }) },
  { where: "ST-00 concept unavailable", screen: screens.entry({ status: {}, capabilities: { concept: "unavailable" } }) },
];

// ---------- registry and fixtures ----------

test("registry: ST-00 to ST-03 map to the entry group, and every entry fixture parses with the strict schema", () => {
  for (const id of ENTRY_IDS) assert.equal(SCREEN_REGISTRY[id]!.group, "entry", id);
  assert.equal(SCREEN_REGISTRY["ST-00"]!.Component, EntryScreen);
  assert.ok(variantsFor("ST-03").length >= 1);
  for (const { where, screen } of entryScreens()) assert.ok(StudioScreenV1Schema.safeParse(screen).success, `${where} parses`);
});

test("every golden fixture and scenario variant for ST-00 to ST-03 renders without throwing, inside the frame, as a built screen (not a stub)", () => {
  const found = entryScreens();
  assert.ok(found.length >= 14, `${found.length} screens`);
  for (const { where, screen } of found) {
    const tree = render(screen), html = flat(tree), elements = all(tree);
    const frame = elements.findIndex(el => attr(el, "data-studio-simulation") === "true"), heading = elements.findIndex(el => /^h[1-6]$/.test(el.tag));
    assert.ok(frame >= 0 && frame < heading, `${where}: the frame comes before the first heading`);
    assert.ok(html.includes(STUDIO_MOCK_FRAME.statement), `${where}: the fixed statement is shown`);
    const marked = withAttr(tree, "data-st-screen");
    assert.equal(marked.length, 1, `${where}: one built screen`);
    assert.equal(attr(marked[0]!, "data-st-screen"), screen.screenId, where);
    assert.equal(withAttr(tree, "data-st-stub").length, 0, `${where}: no stub placeholder remains`);
    assert.ok(!html.includes("not built yet"), where);
  }
});

test("a non-entry screen is refused visibly instead of rendering a wrong layout", () => {
  const tree = bare(GOLDEN_SCREENS["ST-08"]!);
  assert.equal(withAttr(tree, "data-st-screen").length, 0);
  assert.equal(attr(withAttr(tree, "data-st-screen-mismatch")[0]!, "data-st-screen-mismatch"), "ST-08");
});

// ---------- no money, no unsafe markup, no actions that post ----------

const CURRENCY = /[$€£¥₹৳]|\b(USD|EUR|GBP|BDT|AUD|CAD|INR|JPY)\b|\d\s?%|\bprices?\b|\bper (month|year)\b/i;

test("no currency string, no fake percentage and no price wording on any entry screen", () => {
  for (const { where, screen } of entryScreens()) {
    const html = flat(bare(screen, { shopHref: "/products/x" }));
    assert.ok(!CURRENCY.test(html), `${where}: ${html.match(CURRENCY)?.[0]}`);
  }
  for (const value of Object.values(ENTRY_COPY)) assert.ok(!CURRENCY.test(value), value);
});

test("no screen claims a generated, delivered, paid or saved-to-account result: every mention of generating is a denial", () => {
  for (const { where, screen } of entryScreens()) {
    const html = flat(bare(screen));
    const claims = html.replace(/before anything paid|Nothing was charged/g, "");
    assert.ok(!/\bdelivered\b|\bcompleted\b|\bpaid\b|\bcharged\b/i.test(claims), `${where}: no delivered, paid or charged claim`);
    const stripped = html.replace(/Nothing is generated|nothing is generated|does not generate artwork|It does not generate/g, "");
    assert.ok(!/generat(ed|es|ion|ing|e)\b/i.test(stripped), `${where}: "generate" appears only in a denial: ${stripped.match(/.{20}generat\w*.{10}/i)?.[0]}`);
  }
});

test("no form element, no event handler, no client script and no network call: controls are same-site links or disabled buttons", () => {
  for (const { where, screen } of entryScreens()) {
    const tree = bare(screen);
    assert.deepEqual(byTag(tree, "form", "script", "iframe", "object", "embed").map(el => el.tag), [], `${where}: no form or script`);
    for (const el of all(tree)) {
      for (const [name, value] of Object.entries(el.props)) {
        assert.ok(typeof value !== "function", `${where}: <${el.tag}> has a function prop ${name}`);
        assert.ok(!/^on[A-Z]|dangerously[A-Za-z]+|formAction|^action$/.test(name), `${where}: <${el.tag}> has ${name}`);
      }
      if (el.tag === "a") assert.match(String(attr(el, "href")), /^(\/|#)[A-Za-z0-9/_#:-]*$/, `${where}: links stay on this site: ${attr(el, "href")}`);
      if (el.tag === "button") assert.equal(attr(el, "type"), "button", `${where}: a button never submits`);
    }
  }
  const source = read("src/studio/screens/entry.tsx").replace(/^\s*\/\/.*$/gm, "");
  for (const banned of [/\bfetch\s*\(/, /use client/, /dangerously[A-Za-z]+/, /\binnerHTML\b/, /<form\b/, /\bXMLHttpRequest\b/, /\bsendBeacon\b/, /\bWebSocket\b/, /\.css["']/]) assert.doesNotMatch(source, banned, String(banned));
});

test("brief text is rendered as text: markup typed into a brief becomes a string child, never an element", () => {
  const hostile = "<script>alert(1)</script><img src=x onerror=alert(1)>";
  const base = GOLDEN_SCREENS["ST-03"] as Brief03;
  for (const screen of [screens.free({ brief: brief("free", { summary: hostile, exactText: [hostile] }) }), screens.guided({ brief: brief("guided", { summary: hostile, exactText: [hostile] }) }),
    { ...base, brief: { ...base.brief, summary: hostile, exactText: [hostile] } } as StudioScreenV1]) {
    const tree = bare(screen);
    assert.deepEqual(byTag(tree, "script", "img").map(el => el.tag), [], screen.screenId);
    assert.ok(flat(tree).includes(hostile), `${screen.screenId}: shown as text`);
  }
});

// ---------- every available action maps to a control, and nothing else does ----------

test("every available action maps to one control and no control stands for an action that is not available", () => {
  for (const { where, screen } of entryScreens()) {
    const controls = withAttr(bare(screen), "data-action").map(el => String(attr(el, "data-action")));
    if (screen.screenId === "ST-03") assert.deepEqual(controls, screen.availableActions.filter(action => action === "resume"), where);
    else assert.deepEqual(controls, [], `${where}: ST-00 to ST-02 carry navigation only`);
  }
  for (const claim of ["guest", "sign_in_required", "claimed"] as const) {
    const [resume] = withAttr(bare(screens.briefReview(claim)), "data-action");
    assert.equal(resume!.tag, "a", claim);
    assert.equal(attr(resume!, "href"), ENTRY_LINKS.planning);
    assert.equal(attr(resume!, "disabled"), undefined);
  }
  assert.deepEqual(withAttr(bare(screens.briefReview("claimed", { allowed: [] })), "data-action"), [], "an action the server did not allow gets no control");
});

test("ST-03: a blocked claim keeps the action visible but disabled, and the server's reason is tied to it", () => {
  const cases: [Claim, string | null, RegExp][] = [
    ["claim_pending", null, /being moved to your account/],
    ["expired", "DRAFT_EXPIRED", /has expired/],
    ["conflict", "CLAIM_CONFLICT", /already claimed/],
    ["guest", "SSO_BRIDGE_UNAVAILABLE", /Sign-in is unavailable right now/],
    ["claimed", "PLAN_STALE", /changed since you opened it/],
  ];
  for (const [claim, errorCode, reason] of cases) {
    const tree = bare(screens.briefReview(claim, { errorCode, allowed: ["resume"] })), [resume] = withAttr(tree, "data-action");
    assert.equal(resume!.tag, "button", claim);
    assert.equal(attr(resume!, "disabled"), true, claim);
    const why = all(tree).find(el => attr(el, "id") === attr(resume!, "aria-describedby"));
    assert.ok(why && reason.test(text(why)), `${claim}: the reason is tied to the disabled control by aria-describedby`);
    assert.ok(nav(tree, "start-new"), `${claim}: a way out is offered`);
  }
  const closed = bare(screens.briefReview("expired", { errorCode: "DRAFT_EXPIRED", allowed: [] }));
  assert.equal(withAttr(closed, "data-action").length, 0);
  assert.ok(nav(closed, "start-new"));
});

test("ST-03: every claim status states itself, explains the identity step and never says the draft moved when it did not", () => {
  const expected: Record<Claim, RegExp> = { guest: /Guest draft/, sign_in_required: /Sign-in needed/, claim_pending: /Moving your draft/, claimed: /On your account/, expired: /Draft expired/, conflict: /Already claimed/ };
  for (const claim of CLAIMS) {
    const html = flat(bare(screens.briefReview(claim)));
    assert.match(html, expected[claim], claim);
    assert.ok(html.includes(ENTRY_COPY.identityWhy), `${claim}: why a verified identity is needed`);
    assert.ok(html.includes(ENTRY_COPY.directorNote), `${claim}: the next planning step is named and costs nothing`);
    assert.equal(/On your account/.test(html), claim === "claimed", `${claim}: only a claimed draft says it is on the account`);
    assert.equal(html.includes(ENTRY_COPY.guestExpiry), claim === "guest" || claim === "sign_in_required", `${claim}: guest expiry is shown to guests only`);
  }
  assert.match(flat(bare(screens.briefReview("guest"))), /sign-in is simulated here and no account exists/);
});

// ---------- headings, landmarks, names, error association, reading order ----------

test("each screen has one h1 first, no skipped heading level, a root section named by its h1 and a name on every section", () => {
  for (const { where, screen } of entryScreens()) {
    const tree = bare(screen), headings = byTag(tree, "h1", "h2", "h3", "h4");
    assert.equal(headings.filter(el => el.tag === "h1").length, 1, `${where}: one h1`);
    assert.equal(headings[0]!.tag, "h1", `${where}: the h1 comes first`);
    let level = 1;
    for (const heading of headings) { const next = Number(heading.tag.slice(1)); assert.ok(next <= level + 1, `${where}: no skipped level`); level = next; }
    const root = withAttr(tree, "data-st-screen")[0]!;
    assert.equal(root.tag, "section", where);
    assert.equal(attr(headings[0]!, "id"), attr(root, "aria-labelledby"), `${where}: the root is named by the h1`);
    for (const section of byTag(tree, "section")) assert.ok(typeof attr(section, "aria-labelledby") === "string" || typeof attr(section, "aria-label") === "string", `${where}: every section has a name`);
  }
});

test("ids are unique inside a screen and across a whole fixture gallery page, and every reference points at an element", () => {
  const distinct = [...new Map(entryScreens().map(({ screen }) => [JSON.stringify(screen), screen])).values()];
  const gallery = distinct.flatMap(screen => bare(screen)), ids = idsOf(gallery);
  assert.equal(new Set(ids).size, ids.length, "no duplicate id across every screen and variant rendered together");
  for (const { where, screen } of entryScreens()) {
    const tree = bare(screen), own = new Set(idsOf(tree));
    for (const el of withAttr(tree, "aria-labelledby")) assert.ok(own.has(String(attr(el, "aria-labelledby"))), `${where}: aria-labelledby ${attr(el, "aria-labelledby")}`);
    for (const el of withAttr(tree, "aria-describedby")) for (const ref of String(attr(el, "aria-describedby")).split(" ")) assert.ok(own.has(ref), `${where}: aria-describedby ${ref}`);
    for (const el of byTag(tree, "a")) if (String(attr(el, "href")).startsWith("#")) assert.ok(own.has(String(attr(el, "href")).slice(1)), `${where}: in-page link ${attr(el, "href")}`);
  }
  assert.equal(idsOf(bare(GOLDEN_SCREENS["ST-01"]!)).join(), idsOf(bare(GOLDEN_SCREENS["ST-01"]!)).join(), "ids are deterministic for one screen");
});

test("every control has a visible label or name, no placeholder stands in for a label, and text limits match the brief schema", () => {
  for (const { where, screen } of entryScreens()) {
    const tree = bare(screen), labels = byTag(tree, "label");
    for (const control of byTag(tree, "input", "textarea")) {
      const id = attr(control, "id"), inside = labels.some(label => all(label.kids).includes(control));
      if (!inside) assert.ok(typeof id === "string" && labels.some(label => attr(label, "htmlFor") === id), `${where}: <${control.tag} name=${attr(control, "name")}> has a label`);
      assert.equal(attr(control, "placeholder"), undefined, `${where}: no placeholder-only labelling`);
      assert.ok(typeof attr(control, "name") === "string", `${where}: named control`);
      if (control.tag === "textarea" || attr(control, "type") === "text") assert.ok(Number(attr(control, "maxLength")) > 0, `${where}: a length limit`);
    }
    for (const control of [...byTag(tree, "button"), ...byTag(tree, "a")]) assert.ok(text(control).trim().length > 0, `${where}: <${control.tag}> has a name`);
  }
  const limits: Record<string, number> = { niche: 80, motif: 120, referenceMood: 200, prompt: 1200, referenceNote: 200 };
  for (const id of ["ST-01", "ST-02"] as const) for (const control of byTag(bare(GOLDEN_SCREENS[id]!), "input", "textarea")) {
    const limit = limits[String(attr(control, "name"))];
    if (limit) assert.equal(attr(control, "maxLength"), limit, String(attr(control, "name")));
  }
});

test("required controls are marked for assistive technology, and a fixture error is announced once with its code and customer wording", () => {
  const guided = bare(GOLDEN_SCREENS["ST-01"]!), free = bare(GOLDEN_SCREENS["ST-02"]!);
  assert.equal(attr(withAttr(free, "aria-required").find(el => attr(el, "name") === "prompt")!, "aria-required"), "true");
  assert.equal(attr(withAttr(guided, "aria-required").find(el => attr(el, "name") === "rightsAcknowledged")!, "aria-required"), "true");
  for (const [code, pattern] of [["AUTH_REQUIRED", /Sign in to continue/], ["SSO_BRIDGE_UNAVAILABLE", /Sign-in is unavailable/], ["DRAFT_EXPIRED", /expired/], ["CLAIM_CONFLICT", /already claimed/], ["INSUFFICIENT_CREDITS", /unavailable right now/]] as const) {
    const alerts = withAttr(bare(screens.briefReview("guest", { errorCode: code })), "role");
    assert.equal(alerts.length, 1, `${code}: one alert`);
    assert.equal(attr(alerts[0]!, "data-error-code"), code);
    assert.match(text(alerts[0]!), pattern, code);
  }
  assert.equal(withAttr(bare(screens.briefReview("guest")), "role").length, 0, "no alert without an error");
  for (const code of ["AUTH_REQUIRED", "TERMS_NOT_APPROVED"] as const) assert.ok(!CURRENCY.test(flat(bare(screens.entry({ errorCode: code })))), code);
});

test("reading order follows the visual order on every screen", () => {
  const order = (screen: StudioScreenV1, markers: readonly string[]) => {
    const html = flat(bare(screen)); let last = -1;
    for (const marker of markers) { const at = html.indexOf(marker); assert.ok(at > last, `${screen.screenId}: "${marker}" comes after the previous marker`); last = at; }
  };
  order(GOLDEN_SCREENS["ST-00"]!, ["Start with an idea", "Guide Me", "Create Freely", "What happens next", "Already have art?"]);
  order(GOLDEN_SCREENS["ST-01"]!, ["Guide Me", "Draft", "Step 1 of 7", "Step 4 of 7", "Step 7 of 7", "Back to the Studio", "Review brief"]);
  order(GOLDEN_SCREENS["ST-02"]!, ["Create Freely", "Draft", "Your idea", "Your brief, as it will be read", "Back to the Studio", "Review brief"]);
  order(GOLDEN_SCREENS["ST-03"]!, ["Review your brief", "Your brief", "Sign-in", "Edit brief", "Sign in and continue to planning"]);
});

// ---------- the screens, one by one ----------

test("ST-00: Guide Me and Create Freely are equal peers, BYO is independent, the shop link comes from the brand, and nothing is promised", () => {
  const tree = bare(GOLDEN_SCREENS["ST-00"]!, { shopHref: "/products/x" });
  const modes = byTag(tree, "a").filter(el => ["guide_me", "create_freely"].includes(String(attr(el, "data-nav"))));
  assert.equal(modes.length, 2);
  assert.equal(attr(modes[0]!, "className"), attr(modes[1]!, "className"), "the two modes carry the same weight");
  assert.deepEqual(modes.map(el => attr(el, "href")), [ENTRY_LINKS.guide, ENTRY_LINKS.free]);
  assert.equal(attr(nav(tree, "byo"), "href"), "/customize");
  assert.equal(attr(nav(tree, "shop"), "href"), "/products/x");
  assert.equal(byTag(bare(GOLDEN_SCREENS["ST-00"]!), "a").some(el => attr(el, "data-nav") === "shop"), false, "no shop link without a brand path");
  const html = flat(tree);
  assert.ok(html.includes(ENTRY_COPY.noCredits) && html.includes(ENTRY_COPY.freePreview), "no credits, and eligibility is a sign-in check, not a promise");
  assert.ok(!/free preview (is|will be) (yours|available)/i.test(html) && !/you (get|receive) a free/i.test(html));
  assert.equal(byTag(tree, "li").filter(el => attr(el, "data-mode") !== undefined).length, 2);
});

test("ST-00: an unavailable or under-review concept route is said plainly and does not close the brief", () => {
  const tree = bare(screens.entry({ status: {}, capabilities: { concept: "unavailable" } }));
  assert.match(text(withAttr(tree, "data-capability")[0]!), /unavailable right now. You can still write and save a brief/);
  assert.equal(byTag(tree, "a").filter(el => ["guide_me", "create_freely"].includes(String(attr(el, "data-nav")))).length, 2, "both entries stay open");
  assert.match(text(withAttr(bare(screens.entry({ status: {}, capabilities: { concept: "under_review" } })), "data-capability")[0]!), /under review/);
  assert.equal(withAttr(bare(GOLDEN_SCREENS["ST-00"]!), "data-capability").length, 0);
});

test("ST-01: seven steps in order with a step count, an index, previous and next links, a visible draft status and no charge", () => {
  const tree = bare(GOLDEN_SCREENS["ST-01"]!), fieldsets = byTag(tree, "fieldset"), html = flat(tree);
  assert.equal(fieldsets.length, 7);
  fieldsets.forEach((set, index) => assert.match(text(byTag(set.kids, "legend")[0]!), new RegExp(`Step ${index + 1} of 7`)));
  const index = byTag(tree, "nav").find(el => attr(el, "aria-label") === "Guide Me steps")!;
  assert.equal(byTag(index.kids, "a").length, 7);
  assert.equal(byTag(tree, "a").filter(el => attr(el, "data-nav") === "next-step").length, 6);
  assert.equal(byTag(tree, "a").filter(el => attr(el, "data-nav") === "previous-step").length, 6);
  assert.match(html, /Nothing is saved yet/);
  assert.ok(html.includes(ENTRY_COPY.noCredits) && html.includes(ENTRY_COPY.guestExpiry) && html.includes(ENTRY_COPY.notStored));
  const names = byTag(tree, "input", "textarea").map(el => String(attr(el, "name")));
  for (const name of ["niche", "aesthetic", "palette", "motif", "exactText", "referenceMood", "restrictions", "rightsAcknowledged"]) assert.ok(names.includes(name), name);
  const upload = byTag(tree, "button").find(el => text(el) === "Attach a reference")!;
  assert.equal(attr(upload, "disabled"), true);
  assert.ok(text(all(tree).find(el => attr(el, "id") === attr(upload, "aria-describedby"))!).includes(ENTRY_COPY.uploadUnavailable), "the disabled upload says why");
  assert.equal(attr(nav(tree, "review-brief"), "href"), ENTRY_LINKS.brief);
  assert.equal(attr(nav(tree, "switch-mode"), "href"), ENTRY_LINKS.free);
});

test("ST-01 and ST-02: a saved brief is shown with its revision and prefills what the schema allows", () => {
  for (const [id, build, mode] of [["ST-01", screens.guided, "guided"], ["ST-02", screens.free, "free"]] as const) {
    const tree = bare(build({ brief: brief(mode, { revision: 3, exactText: ["SAMPLE", "TWO"], referenceCount: 2 }) })), html = flat(tree);
    assert.match(html, /Saved, revision 3/, id);
    assert.ok(html.includes("SAMPLE · TWO"), id);
    assert.equal(attr(byTag(tree, "textarea").find(el => attr(el, "name") === "exactText")!, "defaultValue"), "SAMPLE\nTWO", `${id}: exact text prefilled one per line`);
    assert.equal(attr(byTag(tree, "input").find(el => attr(el, "name") === "rightsAcknowledged")!, "defaultChecked"), true, `${id}: rights prefilled`);
  }
  const unchecked = bare(screens.free({ brief: brief("free", { rightsAcknowledged: false }) }));
  assert.equal(attr(byTag(unchecked, "input").find(el => attr(el, "name") === "rightsAcknowledged")!, "defaultChecked"), false);
});

test("ST-02: the prompt is required and bounded, switching to Guide Me keeps intent, and the preview is a placeholder until a brief exists", () => {
  const tree = bare(GOLDEN_SCREENS["ST-02"]!), html = flat(tree);
  assert.equal(attr(byTag(tree, "textarea").find(el => attr(el, "name") === "prompt")!, "maxLength"), 1200);
  assert.match(html, /Your brief appears here once you continue. Nothing is generated./);
  assert.match(html, /Switching to Guide Me keeps what you have written as your brief/);
  assert.match(html, /does not generate artwork/);
  assert.equal(attr(nav(tree, "switch-mode"), "href"), ENTRY_LINKS.guide);
  assert.equal(attr(nav(tree, "back"), "href"), ENTRY_LINKS.studio);
  assert.match(flat(bare(screens.free({ brief: brief("free", { summary: "Sample free brief." }) }))), /Sample free brief\./);
});

test("ST-03: the brief is shown with its mode, revision, text and rights; edit goes back to the mode it came from; terms are a placeholder", () => {
  const base = GOLDEN_SCREENS["ST-03"] as Brief03;
  for (const mode of ["guided", "free"] as const) {
    const tree = bare({ ...base, brief: { ...base.brief, entryMode: mode } }), html = flat(tree);
    assert.ok(html.includes(mode === "guided" ? "Guide Me · revision 1" : "Create Freely · revision 1"), mode);
    assert.equal(attr(nav(tree, "edit-brief"), "href"), mode === "guided" ? ENTRY_LINKS.guide : ENTRY_LINKS.free);
    assert.ok(html.includes(ENTRY_COPY.rights));
  }
  assert.match(flat(bare({ ...base, brief: { ...base.brief, rightsAcknowledged: false } })), /Not yet. Confirm the rights box when you edit./);
  assert.match(flat(bare(base)), /Rights confirmed\s*Yes/);
  assert.match(flat(bare(base)), /Exact text\s*SAMPLE/);
});

test("both brands: the screens read no brand, so the same fixture renders for vynvori and memeskins, and each brand supplies only the shop path", () => {
  for (const [id, brand] of Object.entries(BRANDS)) {
    const shop = brand.navigation.main.find(item => item.label === "Shop")?.href, tree = bare(GOLDEN_SCREENS["ST-00"]!, { shopHref: shop });
    assert.equal(withAttr(tree, "data-st-screen").length, 1, id);
    if (shop) assert.equal(attr(nav(tree, "shop"), "href"), shop, id);
  }
  assert.doesNotMatch(read("src/studio/screens/entry.tsx").replace(/^\s*\/\/.*$/gm, ""), /(?<!@)vynvori|memeskins|@\/brands|brands\/|activeBrand/i, "no brand name or brand import in the screen");
});

// ---------- the stylesheet ----------

const ROLE_VARIABLES = new Set(["--surface", "--panel", "--foreground", "--muted", "--rule", "--control", "--focus", "--selected", "--on-selected", "--accent-text", "--max"]);

function selectors(css: string): string[] {
  const out: string[] = [];
  const walk = (block: string) => {
    let depth = 0, start = 0, head = "";
    for (let i = 0; i < block.length; i++) {
      if (block[i] === "{") { if (depth === 0) head = block.slice(start, i).trim(); depth++; if (depth === 1) start = i + 1; }
      else if (block[i] === "}") { depth--; if (depth === 0) { const body = block.slice(start, i); if (head.startsWith("@")) walk(body); else out.push(...head.split(",").map(item => item.trim())); start = i + 1; head = ""; } }
    }
  };
  walk(css.replace(/\/\*[\s\S]*?\*\//g, ""));
  return out;
}

test("entry.css: every selector is under .st-entry, it uses role variables only and carries no brand rule, literal colour, sticky bar or motion", () => {
  const css = read("src/studio/screens/entry.css"), list = selectors(css), body = css.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(list.length > 25, `${list.length} selectors`);
  for (const selector of list) {
    assert.match(selector, /^\.st-entry(?![A-Za-z0-9_])|^\.st-entry-[a-z]+/, `selector outside the st-entry prefix: ${selector}`);
    assert.doesNotMatch(selector, /html|body|data-brand|memeskins|vynvori|\.ms-|\.ed-|\.bag-|:root|^\*/i, selector);
  }
  assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, "no literal colour: every colour is a role variable");
  assert.doesNotMatch(body, /!important/);
  for (const match of body.matchAll(/var\((--[a-z-]+)/g)) assert.ok(ROLE_VARIABLES.has(match[1]!), `${match[1]} is a role variable`);
  assert.match(body, /@media\(max-width:720px\)/, "a narrow-screen rule exists");
  assert.match(body, /min-height:48px/, "controls are at least 48px tall");
  assert.match(body, /outline:3px solid var\(--focus\)/, "a visible focus ring from the role variable");
  assert.doesNotMatch(body, /position:\s*(sticky|fixed)/, "no sticky or fixed bar can cover the price, the consent or the primary action");
  assert.doesNotMatch(body, /animation|transition/, "no motion, so reduced motion needs no special case");
});

// ---------- the pages ----------

test("pages: each mounts the screen with the stylesheet, inside the frame, behind the closure switch; /studio keeps its closed preview", () => {
  for (const [file, id] of [["src/app/studio/guide/page.tsx", "ST-01"], ["src/app/studio/free/page.tsx", "ST-02"]] as const) {
    const source = read(file);
    assert.match(source, new RegExp(`GOLDEN_SCREENS\\["${id}"\\]`), file);
    assert.match(source, /import "@\/studio\/screens\/entry\.css"/, file);
    assert.match(source, /<SimulationFrame controls=\{<SimControls mode="entry" \/>\}>/, `${file}: inside the frame, with the SM8 simulation controls in its slot`);
    assert.match(source, /studioMockSettings\(process\.env, activeBrand\(\)\)\.open\) notFound\(\)/, file);
    assert.match(source, /privatePageMetadata\(/, file);
  }
  const page = read("src/app/studio/brief/[draftId]/page.tsx");
  assert.match(page, /import "@\/studio\/screens\/entry\.css"/);
  assert.match(page, /draftId !== IDS\.draft\) notFound\(\)/, "only the fixture draft id exists");
  assert.ok(page.indexOf("studioMockSettings") < page.indexOf("await params"), "the gate runs before params are read");
  assert.match(page, /Object\.hasOwn\(CLAIM_ERRORS, value\)/, "the claim state is picked from a fixed list");
  const studio = read("src/app/studio/page.tsx");
  assert.match(studio, /publicPageMetadata\("\/studio"\)/, "/studio stays a public route with its registry metadata");
  assert.match(studio, /studioMockSettings\(process\.env, brand\)\.open\) return <ClosedPreview \/>/, "closed returns the preview");
  assert.match(studio, /export const dynamic = "force-dynamic"/, "the switch is read per request");
  assert.ok(studio.indexOf("studioMockSettings(process.env") < studio.indexOf("<EntryScreen"), "the switch is read before the mock screen is built");
  assert.match(studio, /Studio entry preview\. Brief drafting, sign-in, promotional eligibility and generation are unavailable\. No AI credits are used\./, "the closed preview wording is unchanged");
});
