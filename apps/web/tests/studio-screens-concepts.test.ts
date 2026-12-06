import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, Fragment, isValidElement, type ReactNode } from "react";
import { findLeakedInternalFields, StudioScreenV1Schema, type ConceptCardV1, type StudioScreenV1 } from "@vynvori/contracts";
import { STUDIO_MOCK_FRAME } from "../src/lib/spec-copy";
import { GOLDEN_SCREENS, SCENARIOS, variantsFor } from "../src/studio/fixtures";
import { ConceptAction, ConceptsScreen, isSaved, receiptLine } from "../src/studio/screens/concepts";
import { SCREEN_REGISTRY } from "../src/studio/screens/registry";

// M6a SM6. Screens ST-09 to ST-11 (progress, partial, compare and select). The component is display only, so these tests render every golden
// fixture and every scenario variant that reaches the group and check what the customer is told: the saved count, the per-slot receipt, the
// unknown and uncharged wording, the actions offered, the accessible names, and the rules the file itself must keep (no network, no clock, no
// stylesheet import, role variables only; unsafe-markup and eval surfaces are refused by scripts/security-smoke.mjs). Every value is SYNTHETIC. Browser, screen reader and Firefox/WebKit checks are NOT_RUN here (SM8, CI).
const GROUP = ["ST-09", "ST-10", "ST-11"] as const;
type GroupScreen = Extract<StudioScreenV1, { screenId: "ST-09" | "ST-10" | "ST-11" }>;
const SRC = resolve(import.meta.dirname, "../src/studio/screens");

// react-dom/server refuses to load under the react-server condition these tests run with, so this walks the element tree (see studio-settings.test.ts).
function render(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(render).join("");
  if (!isValidElement(node)) return "";
  const { type, props } = node as { type: unknown; props: Record<string, unknown> };
  if (type === Fragment) return render(props.children as ReactNode);
  if (typeof type === "function") return render((type as (p: unknown) => ReactNode)(props));
  const attrs = Object.entries(props).filter(([key, value]) => key !== "children" && value !== undefined && value !== null && typeof value !== "function" && typeof value !== "object")
    .map(([key, value]) => ` ${key === "className" ? "class" : key}="${String(value)}"`).join("");
  return `<${String(type)}${attrs}>${render(props.children as ReactNode)}</${String(type)}>`;
}
const html = (screen: StudioScreenV1) => render(createElement(ConceptsScreen, { screen }));
const textOf = (markup: string) => markup.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const clone = (screen: StudioScreenV1): StudioScreenV1 => StudioScreenV1Schema.parse(JSON.parse(JSON.stringify(screen)));
const actionsIn = (markup: string) => [...markup.matchAll(/data-st-action="([a-z_]+)"/g)].map(match => match[1]!);

const groupScreens = (): { where: string; screen: GroupScreen }[] => {
  const found: { where: string; screen: GroupScreen }[] = [];
  const keep = (where: string, screen: StudioScreenV1) => { if (screen.screenId === "ST-09" || screen.screenId === "ST-10" || screen.screenId === "ST-11") found.push({ where, screen }); };
  for (const id of GROUP) keep(`golden ${id}`, GOLDEN_SCREENS[id]!);
  for (const scenario of SCENARIOS) for (const variant of scenario.variants) keep(`${scenario.id} / ${variant.label}`, variant.screen);
  return found;
};

test("registry: ST-09 to ST-11 render through the concepts group and are no longer the stub", () => {
  for (const id of GROUP) {
    assert.equal(SCREEN_REGISTRY[id]!.group, "concepts");
    const markup = html(GOLDEN_SCREENS[id]!);
    assert.ok(!markup.includes("st-stub") && !markup.includes("not built yet"), `${id} is not the stub`);
    assert.ok(markup.includes(`data-st-screen="${id}"`));
  }
});

test("every fixture and variant in the group renders three separately labelled concepts, one heading, and the saved count the projection supports", () => {
  const all = groupScreens();
  assert.ok(all.length >= 10, `${all.length} group screens`);
  for (const { where, screen } of all) {
    assert.ok(StudioScreenV1Schema.safeParse(screen).success, `${where} parses`);
    const markup = html(screen), saved = screen.conceptCards.filter(isSaved).length;
    for (const n of [1, 2, 3]) assert.ok(markup.includes(`Concept ${n} of 3`), `${where}: concept ${n} label`);
    assert.equal((markup.match(/<h2[ >]/g) ?? []).length, 1, `${where}: one h2`);
    assert.ok((markup.match(/<h3[ >]/g) ?? []).length >= 3, `${where}: card headings`);
    assert.ok(textOf(markup).includes(`${saved} of 3 concepts saved`), `${where}: count ${saved}`);
    assert.equal((markup.match(/<li class="cs-card"/g) ?? []).length, 3, `${where}: three cards`);
    assert.ok(markup.includes('role="status"'), `${where}: status region`);
  }
});

test("no fake progress: no percentage, countdown, estimate, spinner or progress element appears in any rendered screen", () => {
  for (const { where, screen } of groupScreens()) {
    const markup = html(screen), text = textOf(markup);
    assert.ok(!/\d\s*%/.test(text), `${where}: no percentage`);
    assert.ok(!/countdown|remaining|\beta\b|seconds|minutes left|almost done|spinner|loading/i.test(text.replace("There is no countdown.", "")), `${where}: no countdown wording`);
    assert.ok(!/<progress|role="progressbar"|<svg|animate/i.test(markup), `${where}: no progress element or animation`);
  }
});

test("customer-safe wording: no vendor, invoice, provider, cost or currency text, and no leaked internal field", () => {
  const DENY = /vendor|invoice|provider|\bcost\b|\bUSD\b|\bAUD\b|[$€£]|model ref|content sha/i;
  for (const { where, screen } of groupScreens()) {
    assert.deepEqual(findLeakedInternalFields(screen), [], `${where}: fixture is clean`);
    const text = textOf(html(screen));
    assert.ok(!DENY.test(text), `${where}: ${DENY.exec(text)?.[0]}`);
  }
});

test("ST-09: the golden screen shows 0 of 3 saved, labelled states, holds that are not settled, and the sample-amount note", () => {
  const markup = html(GOLDEN_SCREENS["ST-09"]!), text = textOf(markup);
  assert.ok(text.includes("0 of 3 concepts saved"));
  for (const label of ["In progress", "Submitted"]) assert.ok(text.includes(label), label);
  assert.equal((text.match(/held\. Not settled\./g) ?? []).length, 3, "every slot shows its own hold");
  assert.ok(text.includes(STUDIO_MOCK_FRAME.amount), "the sample amount note sits with the amounts");
  assert.ok(text.includes("Receipts 3 of 3, one per concept"));
  assert.ok(!markup.includes("<img"), "no image before a concept is saved");
  assert.deepEqual(actionsIn(markup), ["open_support"], "only the listed safe action is offered");
});

test("progress scenario: 1/3 and 2/3 are separate states, and a concept that is still being stored is not counted as saved", () => {
  const states = variantsFor("ST-10").filter(item => item.scenarioId === "batch-0-1-2-3");
  assert.equal(states.length, 2);
  const one = textOf(html(states[0]!.screen)), two = textOf(html(states[1]!.screen));
  assert.ok(one.includes("1 of 3 concepts saved") && one.includes("In progress") && one.includes("Submitted"));
  assert.ok(two.includes("2 of 3 concepts saved") && two.includes("Saving the image"));
  assert.ok(two.includes("shows as saved only once the store is confirmed"));
});

test("ST-10 partial: saved concepts are viewable, the missing slot says why, final progression is held, and support sits before the money", () => {
  const markup = html(GOLDEN_SCREENS["ST-10"]!), text = textOf(markup);
  assert.equal((markup.match(/<img /g) ?? []).length, 2, "the two saved concepts show their art");
  assert.ok(text.includes("2 of 3 concepts saved"));
  assert.ok(text.includes("Under review") && text.includes("no second attempt is made while it is open"));
  assert.ok(text.includes("Choosing a concept and moving to a final is held"));
  assert.ok(text.includes("held for review"), "the held-for-review hold is kept apart from reserved and settled");
  const support = markup.indexOf('data-st-action="open_support"');
  assert.ok(support > -1 && support < markup.indexOf('class="cs-money"'), "support is reachable before the money detail");
  assert.ok(!actionsIn(markup).includes("select_concept"), "no select action while partial");
  assert.ok(text.includes("mock-case-3"), "the support case reference is shown");
});

test("unknown outcome: the slot keeps its operation id, shows no retry control, and never reads as saved or charged", () => {
  const markup = html(GOLDEN_SCREENS["ST-10"]!), text = textOf(markup);
  assert.ok(text.includes("mock-op-concept-3"));
  assert.ok(!/<button[^>]*>[^<]*(retry|try again)/i.test(markup), "no retry button");
  assert.ok(!actionsIn(markup).some(action => /retry|resubmit|regenerate/.test(action)));
  const third = markup.slice(markup.indexOf('data-slot="3"')), card = third.slice(0, third.indexOf("</li>"));
  assert.ok(!card.includes("<img") && card.includes('data-saved="false"'));
  assert.ok(!/credits? settled\./.test(card), "an unknown slot is not settled");
});

test("verified zero-charge failure: released and not charged, and another attempt is only through support with a new confirmation", () => {
  const variant = variantsFor("ST-10").find(item => item.scenarioId === "two-persisted-third-zero-charge")!;
  const markup = html(variant.screen), text = textOf(markup);
  assert.ok(text.includes("Did not complete, not charged") && text.includes("released. Not charged."));
  assert.ok(text.includes("needs your new confirmation") && text.includes("Nothing starts on its own"));
  assert.ok(!/<button[^>]*>[^<]*(retry|try again)/i.test(markup));
});

test("storage failure and a revoked route: the failed slot is not delivered, the recovery message is shown, and nothing is retried", () => {
  const storage = variantsFor("ST-10").find(item => item.scenarioId === "billed-but-storage-failed")!;
  const stored = textOf(html(storage.screen));
  assert.ok(stored.includes("2 of 3 concepts saved") && stored.includes("not stored safely") && stored.includes("not shown as saved"));
  const revoked = variantsFor("ST-09").find(item => item.scenarioId === "route-revoked-after-bundle-paid")!;
  const markup = html(revoked.screen), text = textOf(markup);
  assert.ok(text.includes("0 of 3 concepts saved") && text.includes("Needs a remedy") && text.includes("nothing is retried blindly"));
  assert.equal((markup.match(/Needs a remedy/g) ?? []).length, 3, "three separate slot states");
  assert.ok(text.includes("mock-case-1"));
});

test("ST-11 compare: three alternatives in a list tied to direction and version, select offered per saved concept, refinements and package state shown", () => {
  const markup = html(GOLDEN_SCREENS["ST-11"]!), text = textOf(markup);
  assert.ok(markup.includes('<ol class="cs-cards" aria-label="Concepts, one per direction">'), "a plain list, not a carousel");
  assert.ok(!/carousel|swipe|slider/i.test(markup));
  assert.equal((markup.match(/<img /g) ?? []).length, 3);
  for (const n of [1, 2, 3]) assert.ok(text.includes(`mock-version-concept-${n}`) && text.includes(`mock-direction-${n}`));
  assert.equal(actionsIn(markup).filter(action => action === "select_concept").length, 3);
  assert.ok(text.includes("Refinement 1 of 2: Available. 0 additional credits.") && text.includes("Refinement 2 of 2: Available."));
  assert.ok(text.includes("Package: All three delivered, included refinements open."));
  assert.ok(markup.includes('href="/studio/projects/mock-project-1/history"'), "history link");
  assert.ok(!actionsIn(markup).includes("authorize_refinement") && !actionsIn(markup).includes("skip_refinement"), "refinement controls belong to ST-12");
});

test("ST-11 selection: the selected concept is marked in text and state, and the other two stay in place", () => {
  const screen = clone(GOLDEN_SCREENS["ST-11"]!) as Extract<StudioScreenV1, { screenId: "ST-11" }>;
  const cards = screen.conceptCards.map((card, index) => ({ ...card, isSelected: index === 1 })) as typeof screen.conceptCards;
  const markup = html({ ...screen, conceptCards: cards });
  assert.ok(markup.includes('data-slot="2" data-state="delivered" data-selected="true"'));
  assert.ok(markup.includes("Concept 2 is selected") && markup.includes('aria-pressed="true"') && markup.includes(">Selected<"));
  assert.equal((markup.match(/data-selected="false"/g) ?? []).length, 2);
  assert.equal((markup.match(/<img /g) ?? []).length, 3, "the others are kept and visible");
});

test("settlement pending: a stored concept whose hold is not settled says so and is not shown as paid", () => {
  const variant = variantsFor("ST-11").find(item => item.scenarioId === "three-stored-settlement-pending")!;
  const text = textOf(html(variant.screen));
  assert.equal((text.match(/still held, settlement pending/g) ?? []).length, 3);
  assert.ok(text.includes("3 of 3 concepts saved") && !/credits? settled\./.test(text));
});

test("a delivered flag without a stored version is not counted or shown as saved", () => {
  const screen = clone(GOLDEN_SCREENS["ST-11"]!) as Extract<StudioScreenV1, { screenId: "ST-11" }>;
  const first: ConceptCardV1 = { ...screen.conceptCards[0], versionId: null, safePreviewUrl: null };
  const cards = [first, screen.conceptCards[1], screen.conceptCards[2]] as typeof screen.conceptCards;
  assert.equal(isSaved(first), false);
  const markup = html({ ...screen, conceptCards: cards });
  assert.ok(textOf(markup).includes("2 of 3 concepts saved"));
  assert.equal((markup.match(/<img /g) ?? []).length, 2);
  assert.equal(actionsIn(markup).filter(action => action === "select_concept").length, 2, "an unsaved concept cannot be selected");
});

test("receipt lines keep reserved, settled, released and held-for-review apart", () => {
  const cards = (GOLDEN_SCREENS["ST-10"] as Extract<StudioScreenV1, { screenId: "ST-10" }>).conceptCards;
  assert.equal(receiptLine({ ...cards[0], operation: null }), "No hold. Nothing is authorized for this concept.");
  assert.match(receiptLine(cards[0]), /^\d+ credits? settled\.$/);
  assert.match(receiptLine(cards[2]), /held for review\. Support case mock-case-3\.$/);
  const running = (GOLDEN_SCREENS["ST-09"] as Extract<StudioScreenV1, { screenId: "ST-09" }>).conceptCards[0];
  assert.match(receiptLine(running), /^\d+ credits? held\. Not settled\.$/);
});

test("only the listed safe actions are rendered, each is live because the server lists it, and no form or handler exists", () => {
  for (const { where, screen } of groupScreens()) {
    const markup = html(screen), actions = actionsIn(markup);
    for (const action of actions) assert.ok(["select_concept", "open_support"].includes(action), `${where}: ${action}`);
    if (actions.includes("open_support")) assert.ok(screen.availableActions.includes("open_support"), `${where}: support only when listed`);
    if (actions.includes("select_concept")) assert.ok(screen.screenId === "ST-11" && screen.availableActions.includes("select_concept"), `${where}: select only on ST-11 when listed`);
    for (const button of markup.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? []) {
      // SM8: a rendered action is one the server lists, so it is a live control with no unavailable reason; the handler is attached by sim-controls.tsx.
      assert.match(button, /^<button[^>]*type="button"/); assert.doesNotMatch(button, /aria-disabled/);
      assert.ok(!button.includes("not available in this simulation yet"), `${where}: a listed action carries no unavailable reason`);
    }
    assert.ok(!/<form|<input|<select|<textarea|onclick|href="javascript/i.test(markup), `${where}: no form or handler`);
  }
});

test("a concept action the server does not list stays aria-disabled, in the tab order, with the reason in its accessible name", () => {
  const listed = render(createElement(ConceptAction, { action: "open_support", label: "Ask support", allowed: ["open_support"] }));
  assert.doesNotMatch(listed, /aria-disabled/); assert.ok(!listed.includes("not available in this simulation yet"));
  for (const allowed of [[], ["select_concept"], ["view_partial"]]) {
    const off = render(createElement(ConceptAction, { action: "open_support", label: "Ask support", allowed }));
    assert.match(off, /^<button[^>]*type="button"/); assert.match(off, /aria-disabled="true"/); assert.ok(!/ disabled=/.test(off), "not the disabled attribute: it stays focusable");
    assert.ok(off.includes("Ask support") && off.includes(", not available in this simulation yet"), "the reason is part of the accessible name");
  }
});

test("accessibility: every image has a descriptive alt, no id is emitted (many variants share one gallery page), regions are named, and headings run h2 then h3", () => {
  for (const { where, screen } of groupScreens()) {
    const markup = html(screen);
    for (const image of markup.match(/<img[^>]*>/g) ?? []) {
      const alt = /alt="([^"]*)"/.exec(image)?.[1];
      assert.ok(alt && alt.length > 10, `${where}: alt text`);
      assert.match(image, /width="600"/); assert.match(image, /height="800"/);
    }
    assert.ok(!/ id="|aria-labelledby|aria-describedby/.test(markup), `${where}: no id or id reference`);
    for (const region of markup.match(/<(section|article|ol)[^>]*>/g) ?? []) assert.match(region, /aria-label="[^"]+"/, `${where}: ${region} is named`);
    assert.ok(!/<h1|<h4/.test(markup), `${where}: only h2 and h3`);
    assert.ok(markup.indexOf("<h2") < markup.indexOf("<h3"), `${where}: h2 before h3`);
  }
});

test("a screen outside the group renders nothing", () => {
  assert.equal(html(GOLDEN_SCREENS["ST-12"]!), "");
  assert.equal(html(GOLDEN_SCREENS["ST-04"]!), "");
});

test("the component source: display only, no stylesheet import, no network, no clock, no client directive, no markup injection", () => {
  const source = readFileSync(resolve(SRC, "concepts.tsx"), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.ok(!/\.css["']/.test(code), "no stylesheet import");
  assert.ok(!/["']use client["']/.test(code));
  assert.ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|innerHTML|new Function/.test(code));
  assert.ok(!/\bDate\b|Math\.random|setTimeout|setInterval|requestAnimationFrame|useEffect|useState|useReducer/.test(code), "no clock, timer or state");
  assert.ok(!/@vynvori\/(db|commerce|shared)|@medusajs|drizzle|server\/|fixtures\//.test(code), "no data, commerce or fixture import");
  assert.ok(source.startsWith("/** @jsxRuntime automatic */\n/** @jsxImportSource react */"), "the two pragma lines");
});

test("the stylesheet: shared role variables only, no colour literal, no animation, every rule scoped to the cs- group", () => {
  const css = readFileSync(resolve(SRC, "concepts.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|oklch\(/i.test(css), "no colour literal");
  assert.ok(!/@import|@keyframes|animation|transition|url\(/i.test(css), "no import, motion or asset url");
  const allowed = new Set(["--surface", "--panel", "--foreground", "--muted", "--rule", "--control", "--focus", "--selected", "--on-selected"]);
  for (const match of css.matchAll(/var\((--[a-z-]+)/g)) assert.ok(allowed.has(match[1]!), `${match[1]} is a shared role`);
  const selectors = css.replace(/@media[^{]*\{/g, "").split("}").map(block => block.split("{")[0]!.trim()).filter(Boolean);
  for (const selector of selectors) for (const part of selector.split(",")) assert.match(part.trim(), /^\.cs(\b|-)/, `${part.trim()} is scoped`);
});
