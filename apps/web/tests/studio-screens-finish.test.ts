import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, Fragment, isValidElement, type ReactNode } from "react";
import { StudioScreenV1Schema, type StudioScreenV1 } from "@vynvori/contracts";
import { STUDIO_MOCK_FRAME } from "../src/lib/spec-copy";
import { GOLDEN_SCREENS, SCENARIOS } from "../src/studio/fixtures";
import { SimulationFrame } from "../src/studio/frame";
import { FinishScreen, FinishSkeleton } from "../src/studio/screens/finish";
import { SCREEN_REGISTRY } from "../src/studio/screens/registry";

// M6a SM7. UI group D: ST-12 to ST-17 render from the golden fixtures and every scenario variant. Pure and deterministic: no browser, no network, no
// database. Every value is SYNTHETIC. A browser, axe and keyboard pass is SM8 and is NOT RUN here.
const FINISH_IDS = ["ST-12", "ST-13", "ST-14", "ST-15", "ST-16", "ST-17"] as const;
const src = resolve(import.meta.dirname, "../src/studio/screens");
const tsx = readFileSync(resolve(src, "finish.tsx"), "utf8");
const css = readFileSync(resolve(src, "finish.css"), "utf8");

// react-dom/server refuses to load under the react-server condition these tests run with, so this walks the element tree. It expands function
// components, escapes text, drops null, false and function props and keeps the attributes a rendered page would carry.
const VOID = new Set(["input", "img", "br", "hr", "meta", "link"]);
const ATTR: Readonly<Record<string, string>> = { className: "class", htmlFor: "for", tabIndex: "tabindex", dateTime: "datetime", defaultChecked: "checked", readOnly: "readonly", maxLength: "maxlength" };
const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function render(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return escape(String(node));
  if (Array.isArray(node)) return node.map(render).join("");
  if (!isValidElement(node)) return "";
  const { type, props } = node as { type: unknown; props: Record<string, unknown> };
  if (type === Fragment) return render(props.children as ReactNode);
  if (typeof type === "function") return render((type as (p: unknown) => ReactNode)(props));
  const tag = String(type);
  const attrs = Object.entries(props).filter(([key, value]) => key !== "children" && value !== undefined && value !== null && value !== false && typeof value !== "function" && typeof value !== "object")
    .map(([key, value]) => value === true ? ` ${ATTR[key] ?? key}` : ` ${ATTR[key] ?? key}="${escape(String(value))}"`).join("");
  return VOID.has(tag) ? `<${tag}${attrs}>` : `<${tag}${attrs}>${render(props.children as ReactNode)}</${tag}>`;
}
const markup = (screen: StudioScreenV1) => render(createElement(FinishScreen, { screen }));
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

const finishScreens = (): { where: string; screen: StudioScreenV1 }[] => [
  ...FINISH_IDS.map(id => ({ where: `golden ${id}`, screen: GOLDEN_SCREENS[id]! })),
  ...SCENARIOS.flatMap(scenario => scenario.variants.filter(item => (FINISH_IDS as readonly string[]).includes(item.screen.screenId))
    .map(item => ({ where: `${scenario.id} / ${item.label}`, screen: item.screen }))),
];
/** A copy of a screen with fields changed, re-parsed with the strict public schema so a test can never build a screen the contract refuses. */
const changed = (screen: StudioScreenV1, patch: Record<string, unknown>): StudioScreenV1 => StudioScreenV1Schema.parse({ ...screen, ...patch });
const byLabel = (label: string, screenId?: string): StudioScreenV1 => {
  const found = SCENARIOS.flatMap(entry => entry.variants).find(entry => entry.label === label && (!screenId || entry.screen.screenId === screenId));
  assert.ok(found, `variant "${label}" exists`);
  return found.screen;
};
const golden = (id: (typeof FINISH_IDS)[number]) => GOLDEN_SCREENS[id]!;
const field = <T,>(screen: StudioScreenV1, key: string): T => (screen as unknown as Record<string, T>)[key]!;
const ids = (html: string) => [...html.matchAll(/ id="([^"]+)"/g)].map(match => match[1]!);
const controls = (html: string) => [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(match => ({
  action: /data-st-action="([^"]+)"/.exec(match[1]!)?.[1] ?? "", disabled: /aria-disabled/.test(match[1]!), describedBy: /aria-describedby="([^"]+)"/.exec(match[1]!)?.[1] ?? null, label: text(match[2]!),
}));
const count = (html: string, needle: string) => html.split(needle).length - 1;
const slot = (ordinal: 1 | 2, state: string, extra: Record<string, unknown> = {}) => ({ state, ordinal, packageId: "mock-package-1", ...extra });
const withSlot = (screen: StudioScreenV1, value: Record<string, unknown>): StudioScreenV1 => changed(screen, { slot: value });
const withStatus = (screen: StudioScreenV1, patch: Record<string, unknown>): StudioScreenV1 => changed(screen, { status: { ...(screen.status as object), ...patch } });
const operation = (state: string, extra: Record<string, unknown> = {}, receipt: Record<string, unknown> = { kind: "reserved", quoteId: "mock-quote-final-1", operationId: "mock-op-final-1", receiptId: "mock-receipt-final-1", heldUnits: 10, settledUnits: 0 }) =>
  ({ state, operationId: "mock-op-final-1", receipt, ...extra });
const ST12_APPLIES = (action: string, state: string) => (action === "restore_refinement" ? state === "skipped" : action === "authorize_refinement" || action === "skip_refinement" ? state === "available" : true);

test("registry: ST-12 to ST-17 are the finish group and render the real screens, not the stub", () => {
  assert.ok(finishScreens().length >= 6 + 14, `${finishScreens().length} finish screens`);
  for (const id of FINISH_IDS) {
    assert.equal(SCREEN_REGISTRY[id]!.group, "finish", id);
    assert.equal(SCREEN_REGISTRY[id]!.Component, FinishScreen, id);
  }
  for (const { where, screen } of finishScreens()) {
    const html = markup(screen);
    assert.ok(html.length > 400, `${where} renders content`);
    assert.ok(!html.includes("st-stub") && !html.includes("not built yet"), `${where} is not the stub`);
    assert.ok(html.includes(`data-st-screen="${screen.screenId}"`) && html.includes(`data-st-stage="${screen.stage}"`), `${where} names its screen and stage`);
  }
});

test("a screen outside the group renders a plain notice and no controls", () => {
  const html = markup(GOLDEN_SCREENS["ST-00"]!);
  assert.ok(html.includes('data-st-unsupported="ST-00"') && controls(html).length === 0);
});

test("frame: every finish screen sits after the simulation frame and the frame comes before the first heading", () => {
  for (const { where, screen } of finishScreens()) {
    const html = render(createElement(SimulationFrame, null, createElement(FinishScreen, { screen })));
    const frame = html.indexOf('data-studio-simulation="true"'), heading = html.search(/<h[1-6]\b/);
    assert.ok(frame >= 0 && heading > frame, `${where}: frame before first heading`);
    assert.ok(html.includes(STUDIO_MOCK_FRAME.statement), `${where}: frame statement`);
  }
});

test("no money and no fake progress: no currency symbol or code, no percentage, no progress element", () => {
  const MONEY = /[$€£¥₹₩₽]|\b(USD|AUD|EUR|GBP|CAD|NZD|JPY|CNY|INR|dollars?|euros?|pounds?|cents?)\b/i;
  for (const { where, screen } of finishScreens()) {
    const html = markup(screen), visible = text(html);
    assert.ok(!MONEY.test(visible), `${where}: currency in "${MONEY.exec(visible)?.[0]}"`);
    assert.ok(!/\d\s*%/.test(visible), `${where}: percentage`);
    assert.ok(!/<progress\b|role="progressbar"|aria-valuenow/.test(html), `${where}: progress element`);
  }
  assert.ok(!MONEY.test(text(render(createElement(FinishSkeleton)))));
});

test("no provider, vendor, invoice or cost wording reaches a customer screen, and no invented deadline appears", () => {
  const DENY = /vendor|invoice|provider id|provider job|providerjob|\bcost\b|medusa|stripe|openai|midjourney/i;
  for (const { where, screen } of finishScreens()) {
    const visible = text(markup(screen));
    assert.ok(!DENY.test(visible), where);
    assert.ok(!/\b\d+\s*(seconds?|minutes?|hours?|days?|weeks?|months?)\b/i.test(visible), `${where}: invented time`);
  }
});

test("actions: every availableActions entry is one control, enabled only when it applies, and a disabled one names a reason that exists", () => {
  for (const { where, screen } of finishScreens()) {
    const html = markup(screen), found = controls(html), present = ids(html);
    for (const action of screen.availableActions) {
      const matches = found.filter(control => control.action === action);
      assert.equal(matches.length, 1, `${where}: exactly one control for ${action}`);
      assert.ok(matches[0]!.label.length > 0, `${where}: ${action} has a name`);
      let enabled = true;
      if (screen.screenId === "ST-12" || screen.screenId === "ST-13") enabled = ST12_APPLIES(action, field<{ state: string }>(screen, "slot").state);
      if (screen.screenId === "ST-14" && action === "authorize_final") enabled = field<{ authorizationHint: { canAuthorize: boolean } } | null>(screen, "quote")?.authorizationHint.canAuthorize ?? false;
      assert.equal(!matches[0]!.disabled, enabled, `${where}: ${action} enabled=${enabled}`);
    }
    for (const control of found.filter(item => !(screen.availableActions as readonly string[]).includes(item.action))) {
      assert.ok(screen.screenId === "ST-14" && control.action === "authorize_final", `${where}: unexpected control ${control.action}`);
    }
    for (const control of found.filter(item => item.disabled)) assert.ok(control.describedBy && present.includes(control.describedBy), `${where}: ${control.action} is disabled with a reason element`);
    assert.ok(!/<form\b|<a\b/.test(html), `${where}: no form and no link`);
  }
});

test("accessibility: one h2, no skipped heading level, unique ids, every id reference resolves, every field has a label", () => {
  for (const { where, screen } of finishScreens()) {
    const html = markup(screen), levels = [...html.matchAll(/<h([1-6])\b/g)].map(match => Number(match[1]));
    assert.equal(levels.filter(level => level === 2).length, 1, `${where}: one h2`);
    assert.equal(levels[0], 2, `${where}: starts at h2`);
    levels.forEach((level, index) => assert.ok(index === 0 || level - levels[index - 1]! <= 1, `${where}: heading jump ${levels[index - 1]} to ${level}`));
    const present = ids(html);
    assert.equal(new Set(present).size, present.length, `${where}: unique ids`);
    for (const match of html.matchAll(/aria-(?:labelledby|describedby)="([^"]+)"/g)) assert.ok(present.includes(match[1]!), `${where}: ${match[1]} resolves`);
    assert.ok(/<section [^>]*aria-labelledby="st-fn-h-/.test(html), `${where}: the screen is a labelled region`);
    for (const input of html.matchAll(/<(?:input|textarea)\b[^>]*>/g)) {
      const before = html.slice(0, input.index!);
      assert.ok(before.lastIndexOf("<label") > before.lastIndexOf("</label>"), `${where}: a field sits inside a label`);
    }
    for (const image of html.matchAll(/<img\b[^>]*>/g)) assert.ok(/ alt="[^"]+"/.test(image[0]), `${where}: an image has an accessible name`);
    assert.ok(/<p [^>]*role="status"/.test(html), `${where}: one polite status line`);
    if (screen.errorCode) assert.ok(/role="alert"/.test(html), `${where}: an error is announced`);
    else assert.ok(!/role="alert"/.test(html), `${where}: no error, no alert`);
  }
});

test("ids stay unique when different screens share one page (the fixture gallery)", () => {
  const seen = new Map<string, string>();
  for (const { where, screen } of finishScreens()) {
    const key = JSON.stringify(screen);
    for (const id of ids(markup(screen)).filter(item => item.startsWith("st-fn-"))) {
      const owner = seen.get(id);
      assert.ok(owner === undefined || owner === key, `${where} reuses ${id}`);
      seen.set(id, key);
    }
  }
});

test("rendering is deterministic: the same screen gives the same markup, and the screen file reads no clock, timer or randomness", () => {
  for (const { screen } of finishScreens()) assert.equal(markup(screen), markup(screen));
  assert.ok(!/\bMath\.random\b|\bDate\b|\bperformance\.now\b|\bsetTimeout\b|\bsetInterval\b|\brequestAnimationFrame\b|\brandomUUID\b/.test(tsx.replace(/\/\/.*$/gm, "")));
});

test("an unknown, pending or under-review final is never shown as delivered", () => {
  for (const { where, screen } of finishScreens().filter(item => item.screen.screenId === "ST-16")) {
    const operationState = field<{ state: string }>(screen, "finalOperation").state, html = markup(screen), visible = text(html);
    if (operationState === "delivered") continue;
    assert.ok(!html.includes("data-st-delivered") && !visible.includes("Final saved") && !visible.includes("Saved version") && !html.includes("st-fn-preview"), `${where}: not delivered`);
  }
});

// ---------- ST-12 and ST-13 ----------

test("ST-12: an available slot shows the source, four typed fields, zero extra credits, skip, leave and no-retry wording, and the right controls", () => {
  const html = markup(golden("ST-12")), visible = text(html);
  assert.ok(visible.includes("Guided refinement 1 of 2") && visible.includes("Included refinement 1 of 2") && visible.includes("No additional credits are used"));
  assert.ok(visible.includes("never charges you a second time") && visible.includes("Everything here is typed"));
  assert.ok(html.includes('data-st-source="mock-version-concept-1"'));
  for (const key of ["change", "keep", "exact-typography", "constraints"]) assert.ok(html.includes(`data-st-field="${key}"`), key);
  assert.ok(/<fieldset[^>]*>\s*<legend>/.test(html));
  assert.ok(visible.includes("skip this refinement for now and restore it later") && visible.includes("does not cancel a refinement that has started"));
  const found = controls(html);
  assert.deepEqual(found.map(control => control.action), ["authorize_refinement", "skip_refinement", "restore_refinement"]);
  assert.deepEqual(found.map(control => control.disabled), [false, false, true], "restore is off for a slot that is not skipped");
  assert.equal(found[0]!.label, "Generate this refinement");
  assert.ok(visible.includes("not skipped, so there is nothing to restore"));
});

test("ST-12: a skipped slot offers restore, hides the fields and turns Generate and Skip off with the reason", () => {
  const html = markup(byLabel("Slot 1 skipped")), visible = text(html);
  assert.ok(html.includes('data-st-state="skipped"') && !html.includes('data-st-field="change"'));
  const found = controls(html);
  assert.equal(found.find(control => control.action === "restore_refinement")!.disabled, false);
  assert.ok(found.find(control => control.action === "authorize_refinement")!.disabled && found.find(control => control.action === "skip_refinement")!.disabled);
  assert.ok(visible.includes("Restore it first") && visible.includes("restore it later, while the package is still open"));
  assert.ok(html.includes('data-st-slot="1"') && html.includes('data-st-slot-state="skipped"'), "both slots are shown at a glance");
});

test("ST-12: a used slot stays used, shows its operation and saved version, offers support and never Generate", () => {
  const screen = byLabel("Slot 1 used, quality case open"), html = markup(screen), visible = text(html);
  assert.ok(html.includes('data-st-state="used"') && html.includes("mock-op-refinement-1") && html.includes("mock-version-refinement-1"));
  assert.ok(visible.includes("slot stays used") && !html.includes('data-st-field="change"'));
  assert.ok(controls(html).find(control => control.action === "authorize_refinement")!.disabled);
  assert.ok(html.includes("data-st-case=") && visible.includes("does not change your slots or your balance"));
});

test("ST-12: a pending, unknown or closed slot is locked, never offers Generate, and an unknown slot is not used up", () => {
  const base = golden("ST-12");
  for (const [state, extra, expected] of [
    ["pending", { sourceVersionId: "mock-version-concept-1", operationId: "mock-op-refinement-1" }, "same operation continues"],
    ["unknown", { sourceVersionId: "mock-version-concept-1", operationId: "mock-op-refinement-1" }, "not used up and nothing is started again"],
    ["forfeited", { closureCause: "final_delivered" }, "package is closed"],
  ] as const) {
    const html = markup(withSlot(base, slot(1, state, extra))), visible = text(html);
    assert.ok(html.includes(`data-st-state="${state}"`) && visible.includes(expected), state);
    assert.ok(!html.includes('data-st-field="change"') && !/type="checkbox"/.test(html), `${state}: no fields`);
    const found = controls(html);
    assert.ok(found.find(control => control.action === "authorize_refinement")!.disabled && found.find(control => control.action === "skip_refinement")!.disabled, `${state}: Generate and Skip are off`);
    assert.ok(found.find(control => control.action === "restore_refinement")!.disabled, `${state}: Restore is off`);
    assert.ok(!/\d\s*%/.test(visible), `${state}: no percentage`);
  }
  assert.ok(markup(withSlot(base, slot(1, "forfeited", { closureCause: "final_delivered" }))).includes("the final was saved"));
});

test("ST-13: slot 2 shows its own ordinal and the state of slot 1, and keeps the lineage visible", () => {
  const html = markup(golden("ST-13")), visible = text(html);
  assert.ok(visible.includes("Guided refinement 2 of 2") && visible.includes("Included refinement 2 of 2") && visible.includes("No additional credits are used"));
  assert.ok(visible.includes("Refinement 1 of 2: Skipped") && visible.includes("Refinement 2 of 2 (this screen): Available"));
  assert.equal(count(html, "data-st-slot="), 2);
  assert.ok(html.includes('data-st-source="mock-version-concept-1"'));
});

// ---------- ST-14 ----------

test("ST-14: a separate Standard quote shows the version, sample amounts, wallet, expiry, terms and the forfeiture notice before the consent and the button", () => {
  const html = markup(golden("ST-14")), visible = text(html);
  assert.ok(visible.includes("separate, new quote") && visible.includes("Standard final") && !visible.includes("Premium"), "Standard only, Premium not shown unless proven");
  assert.ok(html.includes('data-st-source="mock-version-concept-1"') && html.includes('data-st-tier="standard"'));
  assert.ok(count(html, "st-fn-sample") >= 3 && visible.includes(STUDIO_MOCK_FRAME.amount), "sample amount labels");
  assert.ok(html.includes('data-st-wallet="covers"') && /Quote expires.*2000-01-01 01:00 UTC/.test(visible) && visible.includes("Available after you authorize"));
  assert.ok(visible.includes("No garment, printing or shipping is included") && visible.includes("not decided here") && visible.includes("Terms this quote refers to"));
  assert.ok(visible.includes("those refinements can no longer be used") && visible.includes("terms not approved") && html.includes('data-st-forfeiture="mock-terms-not-approved"'));
  const at = (needle: string) => html.indexOf(needle);
  assert.ok(at('aria-label="Quote"') < at('aria-label="Wallet before and after"') && at('aria-label="Wallet before and after"') < at('aria-label="Unused refinements"')
    && at('aria-label="Unused refinements"') < at('aria-label="Terms"') && at('aria-label="Terms"') < at('aria-label="Consent"') && at('aria-label="Consent"') < at('data-st-action="authorize_final"'), "the disclosure comes before the consent and the button");
  assert.ok(/type="checkbox" required/.test(html) && html.includes('data-st-can-authorize="true"'));
  assert.deepEqual(controls(html).map(control => control.action).sort(), ["authorize_final", "inspect_final_quote", "save_version"]);
  assert.equal(controls(html).find(control => control.action === "save_version")!.label, "Save and exit");
});

test("ST-14: used and unused refinements are listed with the disclosure, and a held outcome keeps refinements held not used up", () => {
  const screen = withStatus(golden("ST-14"), { refinements: [slot(1, "used", { sourceVersionId: "mock-version-concept-1", deliveredVersionId: "mock-version-refinement-1", operationId: "mock-op-refinement-1" }), slot(2, "skipped", { sourceVersionId: null })] });
  const html = markup(screen), visible = text(html);
  assert.equal(count(html, "data-st-slot="), 4, "two slots in the glance and the same two in the disclosure list");
  assert.ok(visible.includes("1 used, 1 unused") && visible.includes("held, not used up"));
});

test("ST-14: a Premium quote is labelled Premium and shows its qualification line", () => {
  const base = golden("ST-14"), quote = field<Record<string, unknown>>(base, "quote");
  const html = markup(changed(base, { quote: { ...quote, offerKind: "final_premium" } })), visible = text(html);
  assert.ok(html.includes('data-st-tier="premium"') && visible.includes("Premium final") && visible.includes("Qualified Premium final"));
});

test("ST-14: terms not approved disables authorization with the reason and keeps the quote readable", () => {
  const screen = byLabel("Terms not approved", "ST-14"), html = markup(screen), visible = text(html);
  assert.ok(html.includes('data-st-can-authorize="false"') && html.includes('data-st-error="TERMS_NOT_APPROVED"') && visible.includes("terms for this step are not approved"));
  const authorize = controls(html).find(control => control.action === "authorize_final")!;
  assert.ok(authorize.disabled && authorize.describedBy, "authorize is disabled with a reason");
  assert.ok(visible.includes("separate, new quote") && html.includes('aria-label="Unused refinements"'), "the quote and the disclosure stay");
});

test("ST-14: insufficient credits disable authorization, say so and never auto top up", () => {
  const base = golden("ST-14"), quote = field<{ wallet: object; authorizationHint: object }>(base, "quote");
  const screen = changed(base, { quote: { ...quote, wallet: { ...quote.wallet, availableUnits: 3 }, authorizationHint: { ...quote.authorizationHint, canAuthorize: false, reasonCodes: ["INSUFFICIENT_CREDITS"] } } });
  const html = markup(screen), visible = text(html);
  assert.ok(html.includes('data-st-wallet="short"') && visible.includes("Not enough to authorize") && visible.includes("does not cover this final") && visible.includes("A top-up never authorizes a final by itself"));
  assert.ok(controls(html).find(control => control.action === "authorize_final")!.disabled);
});

test("ST-14: when no quote is offered there is no price, no consent box and no authorize control", () => {
  const screen = changed(golden("ST-14"), { quote: null, availableActions: ["open_support"] }), html = markup(screen), visible = text(html);
  assert.ok(visible.includes("No final quote is offered right now") && !html.includes('type="checkbox"') && !html.includes("authorize_final") && !html.includes("data-st-quote"));
  assert.deepEqual(controls(html).map(control => control.action), ["open_support"]);
});

// ---------- ST-15 ----------

test("ST-15: a final is unavailable, nothing is charged or held, the reason comes before the artwork, and nothing is called print-qualified", () => {
  const html = markup(golden("ST-15")), visible = text(html);
  assert.ok(visible.includes("Final rendering unavailable") && visible.includes("No final is charged and no new hold is placed") && visible.includes("Nothing is deleted"));
  assert.ok(html.includes('data-st-reason="STANDARD_FINAL_UNQUALIFIED"') && visible.includes("A qualified Standard final is not available"));
  assert.ok(visible.includes("Not print-qualified") && visible.includes("Nothing on this screen is a generated result"));
  assert.ok(html.indexOf('data-st-reasons="true"') < html.indexOf("st-fn-versions"), "textual readiness comes before the artwork");
  assert.equal(count(html, "data-st-version="), 3);
  assert.ok(!html.includes("authorize_final") && !html.includes("data-st-quote") && !html.includes('type="checkbox"') && !html.includes("st-fn-quote"));
  assert.deepEqual(controls(html).map(control => control.action).sort(), ["open_support", "save_version", "use_version"]);
  assert.ok(visible.includes("Qualified Standard final Not available") && visible.includes("none of this promises a printed garment"));
});

test("ST-15: a route lost after purchase keeps the work, shows the recovery notice and the case, and never forfeits anything", () => {
  const base = golden("ST-15");
  const lost = changed(base, {
    reasonCodes: ["CONCEPT_MODEL_UNQUALIFIED", "RIGHTS_REVOKED"],
    recovery: { kind: "concept_route_unavailable", projectId: "mock-project-1", packageId: "mock-package-1", phase: "after_authorization", supportCaseId: "mock-case-1", mayStartPaidConcepts: false, customerMessage: "The concept route is unavailable. Your operations and holds are kept, a case is open, and nothing is retried blindly." },
    supportCases: [{ caseId: "mock-case-1", kind: "lost_capability", state: "open", publicMessage: "The route is unavailable. Your work is kept and a case is open." }],
  });
  const html = markup(lost), visible = text(html);
  assert.ok(html.includes('data-st-recovery="concept_route_unavailable"') && html.includes("data-st-case=\"mock-case-1\"") && html.includes('data-st-reason="RIGHTS_REVOKED"'));
  assert.ok(visible.includes("Saved work is shown only as far as the rights allow") && count(html, "data-st-version=") === 3);
});

test("ST-15: no saved version shows an empty state, and an unknown reason class still gives a plain explanation", () => {
  const html = markup(changed(golden("ST-15"), { reasonCodes: [], savedVersions: [] })), visible = text(html);
  assert.ok(html.includes('data-st-empty="versions"') && visible.includes("No saved versions yet") && visible.includes("A qualified final is not available for your region"));
});

// ---------- ST-16 ----------

test("ST-16: a delivered final names its saved version and receipt, offers the version choice, a quality field and the no-money-change note", () => {
  const html = markup(golden("ST-16")), visible = text(html);
  assert.ok(html.includes('data-st-delivered="true"') && visible.includes("Final saved") && visible.includes("Settled 10 credits") && html.includes("mock-version-final-1") && html.includes("mock-receipt-final-1"));
  assert.ok(visible.includes("does not change what was reserved or settled") && visible.includes("does not skip human print quality review") && visible.includes("A paid order is not permission to print"));
  assert.deepEqual(controls(html).map(control => control.action).sort(), ["open_support", "report_quality", "request_quoted_revision", "save_version", "use_version"]);
  assert.equal(controls(html).find(control => control.action === "request_quoted_revision")!.label, "Request another revision (a new quote)");
  assert.ok(html.includes('data-st-field="quality-description"') && visible.includes("Closed") && visible.includes("package is closed"));
});

test("ST-16: an unknown outcome keeps the hold, says nothing was cancelled or delivered, opens a case and retries nothing", () => {
  const html = markup(byLabel("Final under review", "ST-16")), visible = text(html);
  assert.ok(html.includes('data-st-state="under_review"') && visible.includes("Held for review: 10 credits") && visible.includes("nothing here says it was cancelled") && visible.includes("nothing is retried"));
  assert.ok(html.includes('data-st-error="PACKAGE_CLOSURE_PENDING"') && html.includes('data-st-recovery="final_unresolved"') && html.includes("data-st-case="));
  assert.ok(visible.includes("held, not used up") && visible.includes("Closing, waiting for the final"));
  assert.deepEqual(controls(html).map(control => control.action), ["open_support"]);
  assert.ok(!html.includes('data-st-field="quality-description"'));
});

test("ST-16: a persistence failure is not shown as delivered and a verified uncharged failure says nothing was charged", () => {
  const persistence = markup(byLabel("Persistence under review", "ST-16"));
  assert.ok(persistence.includes('data-st-error="ARTIFACT_PERSISTENCE_UNCONFIRMED"') && text(persistence).includes("not shown as delivered"));
  const initial = markup(byLabel("Reopened after release", "ST-16")), visible = text(initial);
  assert.ok(initial.includes('data-st-state="verified_uncharged_failure"') && visible.includes("Released 10 credits. Nothing was charged.") && visible.includes("a new quote and a new confirmation"));
  assert.ok(initial.includes('data-st-recovery="final_verified_uncharged_failure"') && visible.includes("Open, refinements available") && visible.includes("unused included refinements are still available"));
  const revised = markup(byLabel("Original stays closed", "ST-16")), revisedText = text(revised);
  assert.ok(revised.includes('data-st-earlier="mock-version-final-1"') && revisedText.includes("Your earlier final") && revisedText.includes("is unchanged") && revisedText.includes("Closed refinements are not restored"));
  assert.ok(!revised.includes("data-st-delivered") && !revisedText.includes("Final saved"), "the failed revision is not shown as delivered");
});

test("ST-16: queued, running and persisting final operations show no percentage, no saved version and the same operation on reload", () => {
  for (const state of ["queued", "running", "artifact_persisting"] as const) {
    const screen = changed(golden("ST-16"), { finalOperation: operation(state), finalVersionId: null, availableActions: ["open_support"] });
    const html = markup(screen), visible = text(html);
    assert.ok(html.includes(`data-st-state="${state}"`) && !html.includes("data-st-delivered") && !/\d\s*%/.test(visible) && !visible.includes("Saved version"), state);
    assert.ok(visible.includes("same operation continues") && visible.includes("Reserved 10 credits. Settled 0."), state);
  }
});

// ---------- ST-17 ----------

test("ST-17: a saved final completes the project, lists every version oldest first with its lineage and rights, and says history never changes", () => {
  const html = markup(golden("ST-17")), visible = text(html);
  assert.ok(visible.includes("Project complete") && html.includes('data-st-complete="true"'));
  assert.equal(count(html, "data-st-version="), 4);
  const order = ["mock-version-concept-1", "mock-version-concept-2", "mock-version-concept-3", "mock-version-final-1"].map(id => html.indexOf(`data-st-version="${id}"`));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "the order the server gave is kept");
  assert.ok(visible.includes("a first version") && visible.includes("from mock-version-concept-1") && visible.includes("Final · Saved") && visible.includes("Simulation: rights wording is a placeholder"));
  assert.ok(visible.includes("never changed") && visible.includes("outside this simulation"));
  assert.ok(/<ol [^>]*aria-label="Versions, oldest first"/.test(html), "the timeline is a linear ordered list");
  assert.deepEqual(controls(html).map(control => control.action).sort(), ["save_version", "use_version"]);
});

test("ST-17: without a saved final the project is not called complete, and an empty history says so", () => {
  const branches = byLabel("History keeps both branches", "ST-17"), html = markup(branches), visible = text(html);
  assert.ok(visible.includes("Version history") && !visible.includes("Project complete") && html.includes('data-st-complete="false"') && visible.includes("not complete until a final is saved"));
  assert.equal(count(html, "data-st-version="), 4);
  const unsaved = field<{ kind: string }[]>(golden("ST-17"), "savedVersions").map(item => (item.kind === "final" ? { ...item, saved: false } : item));
  assert.ok(!text(markup(changed(golden("ST-17"), { savedVersions: unsaved }))).includes("Project complete"), "an unsaved final does not complete the project");
  const empty = markup(changed(golden("ST-17"), { savedVersions: [] }));
  assert.ok(empty.includes('data-st-empty="versions"') && text(empty).includes("No versions are saved yet"));
});

test("skeleton: busy, no percentage, no claim of progress", () => {
  const html = render(createElement(FinishSkeleton));
  assert.ok(html.includes('aria-busy="true"') && html.includes('data-st-skeleton="finish"') && !/\d\s*%/.test(text(html)));
});

test("stylesheet: only .st-fn selectors, role variables only, no sticky or fixed bar, no import, no colour literal, no important", () => {
  const selectors: string[] = [], variables = new Set<string>();
  const walk = (block: string) => {
    let depth = 0, start = 0, head = "";
    for (let i = 0; i < block.length; i++) {
      const ch = block[i];
      if (ch === "{") { if (depth === 0) head = block.slice(start, i).trim(); depth++; }
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const body = block.slice(block.indexOf("{", start) + 1, i);
          if (/^@(media|supports)/.test(head)) walk(body); else if (!head.startsWith("@")) selectors.push(...head.split(",").map(part => part.trim()));
          start = i + 1;
        }
      }
    }
  };
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
  walk(bare);
  for (const match of bare.matchAll(/var\((--[a-z-]+)/g)) variables.add(match[1]!);
  assert.ok(selectors.length > 40, `${selectors.length} selectors found`);
  assert.deepEqual(selectors.filter(selector => !selector.startsWith(".st-fn")), []);
  assert.deepEqual([...variables].filter(name => !["--surface", "--panel", "--foreground", "--muted", "--rule", "--control", "--focus", "--selected", "--on-selected"].includes(name)), []);
  assert.ok(!/position\s*:\s*(sticky|fixed)|@import|!important|#[0-9a-f]{3,8}\b|rgba?\(|\bdata-brand\b|memeskins/i.test(bare));
  assert.ok(/prefers-reduced-motion/.test(bare) && /min-height\s*:\s*4[48]px/.test(bare), "reduced motion and a 44px or larger target");
});

test("source: a presentational screen file with no stylesheet import, no client code, no network and no form", () => {
  const code = tsx.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.ok(!/\.css["']/.test(code) && !/["']use client["']/.test(tsx) && !/\buse(State|Effect|Ref|Reducer|Memo|Callback|Transition)\b/.test(code));
  assert.ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|<form\b|<a\b|new Function/.test(code));
  const specifiers = [...code.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map(match => match[1]);
  assert.deepEqual(specifiers.sort(), ["../../lib/spec-copy", "../types", "@vynvori/contracts", "react"].sort());
});
