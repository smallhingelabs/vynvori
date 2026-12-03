import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, Fragment, isValidElement, type ReactNode } from "react";
import { StudioScreenV1Schema, type StudioScreenV1 } from "@vynvori/contracts";
import { STUDIO_MOCK_FRAME } from "../src/lib/spec-copy";
import { GOLDEN_SCREENS, SCENARIOS } from "../src/studio/fixtures";
import { SimulationFrame } from "../src/studio/frame";
import { PlanningScreen, PlanningSkeleton } from "../src/studio/screens/planning";
import { SCREEN_REGISTRY } from "../src/studio/screens/registry";

// M6a SM5. UI group B: ST-04 to ST-08 render from the golden fixtures and every scenario variant. Pure and deterministic: no browser, no network, no
// database. Every value is SYNTHETIC. A browser, axe and keyboard pass is SM8 and is NOT RUN here.
const PLANNING_IDS = ["ST-04", "ST-05", "ST-06", "ST-07", "ST-08"] as const;
const src = resolve(import.meta.dirname, "../src/studio/screens");
const tsx = readFileSync(resolve(src, "planning.tsx"), "utf8");
const css = readFileSync(resolve(src, "planning.css"), "utf8");

// react-dom/server refuses to load under the react-server condition these tests run with, so this walks the element tree. It expands function
// components, escapes text, drops null, false and function props and keeps the attributes a rendered page would carry.
const VOID = new Set(["input", "img", "br", "hr", "meta", "link"]);
const ATTR: Readonly<Record<string, string>> = { className: "class", htmlFor: "for", tabIndex: "tabindex", dateTime: "datetime", defaultChecked: "checked", readOnly: "readonly" };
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
const markup = (screen: StudioScreenV1) => render(createElement(PlanningScreen, { screen }));
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

const planningScreens = (): { where: string; screen: StudioScreenV1 }[] => [
  ...PLANNING_IDS.map(id => ({ where: `golden ${id}`, screen: GOLDEN_SCREENS[id]! })),
  ...SCENARIOS.flatMap(scenario => scenario.variants.filter(item => (PLANNING_IDS as readonly string[]).includes(item.screen.screenId))
    .map(item => ({ where: `${scenario.id} / ${item.label}`, screen: item.screen }))),
];
/** A copy of a screen with fields changed, re-parsed with the strict public schema so a test can never build a screen the contract refuses. */
const changed = (screen: StudioScreenV1, patch: Record<string, unknown>): StudioScreenV1 => StudioScreenV1Schema.parse({ ...screen, ...patch });
const byLabel = (label: string): StudioScreenV1 => {
  const found = SCENARIOS.flatMap(entry => entry.variants).find(entry => entry.label === label);
  assert.ok(found, `variant "${label}" exists`);
  return found.screen;
};
const ids = (html: string) => [...html.matchAll(/ id="([^"]+)"/g)].map(match => match[1]!);
const controls = (html: string) => [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(match => ({
  action: /data-st-action="([^"]+)"/.exec(match[1]!)?.[1] ?? "", disabled: /aria-disabled/.test(match[1]!), describedBy: /aria-describedby="([^"]+)"/.exec(match[1]!)?.[1] ?? null, label: text(match[2]!),
}));
const count = (html: string, needle: string) => html.split(needle).length - 1;

test("registry: ST-04 to ST-08 are the planning group and render the real screens, not the stub", () => {
  assert.ok(planningScreens().length >= 5 + 10, `${planningScreens().length} planning screens`);
  for (const id of PLANNING_IDS) {
    assert.equal(SCREEN_REGISTRY[id]!.group, "planning", id);
    assert.equal(SCREEN_REGISTRY[id]!.Component, PlanningScreen, id);
  }
  for (const { where, screen } of planningScreens()) {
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

test("frame: every planning screen sits after the simulation frame and the frame comes before the first heading", () => {
  for (const { where, screen } of planningScreens()) {
    const html = render(createElement(SimulationFrame, null, createElement(PlanningScreen, { screen })));
    const frame = html.indexOf('data-studio-simulation="true"'), heading = html.search(/<h[1-6]\b/);
    assert.ok(frame >= 0 && heading > frame, `${where}: frame before first heading`);
    assert.ok(html.includes(STUDIO_MOCK_FRAME.statement), `${where}: frame statement`);
  }
});

test("no money and no fake progress: no currency symbol or code, no percentage, no progress element", () => {
  const MONEY = /[$€£¥₹₩₽]|\b(USD|AUD|EUR|GBP|CAD|NZD|JPY|CNY|INR|dollars?|euros?|pounds?|cents?)\b/i;
  for (const { where, screen } of planningScreens()) {
    const html = markup(screen), visible = text(html);
    assert.ok(!MONEY.test(visible), `${where}: currency in "${MONEY.exec(visible)?.[0]}"`);
    assert.ok(!/\d\s*%/.test(visible), `${where}: percentage`);
    assert.ok(!/<progress\b|role="progressbar"|aria-valuenow/.test(html), `${where}: progress element`);
  }
  assert.ok(!MONEY.test(text(render(createElement(PlanningSkeleton)))));
});

test("no provider, vendor, invoice or cost wording reaches a customer screen", () => {
  const DENY = /vendor|invoice|provider id|provider job|providerjob|\bcost\b|medusa|stripe|openai|midjourney/i;
  for (const { where, screen } of planningScreens()) assert.ok(!DENY.test(text(markup(screen))), where);
});

test("actions: every availableActions entry is one enabled control, and a control beyond that list is disabled with a reason that exists", () => {
  const EXTRA_ALLOWED: Readonly<Record<string, readonly string[]>> = { "ST-06": ["authorize_promo"], "ST-08": ["authorize_bundle"] };
  for (const { where, screen } of planningScreens()) {
    const html = markup(screen), found = controls(html), present = ids(html);
    for (const action of screen.availableActions) {
      const matches = found.filter(control => control.action === action);
      assert.equal(matches.length, 1, `${where}: exactly one control for ${action}`);
      assert.equal(matches[0]!.disabled, false, `${where}: ${action} is enabled`);
      assert.ok(matches[0]!.label.length > 0, `${where}: ${action} has a name`);
    }
    for (const control of found.filter(item => !(screen.availableActions as readonly string[]).includes(item.action))) {
      assert.ok((EXTRA_ALLOWED[screen.screenId] ?? []).includes(control.action), `${where}: unexpected control ${control.action}`);
      assert.ok(control.disabled && control.describedBy && present.includes(control.describedBy), `${where}: ${control.action} is disabled with a reason element`);
    }
    assert.ok(!/<form\b|<a\b|dangerouslySetInnerHTML/.test(html), `${where}: no form and no link`);
  }
});

test("accessibility: one h2, no skipped heading level, unique ids, every id reference resolves, every field has a label", () => {
  for (const { where, screen } of planningScreens()) {
    const html = markup(screen), levels = [...html.matchAll(/<h([1-6])\b/g)].map(match => Number(match[1]));
    assert.equal(levels.filter(level => level === 2).length, 1, `${where}: one h2`);
    assert.equal(levels[0], 2, `${where}: starts at h2`);
    levels.forEach((level, index) => assert.ok(index === 0 || level - levels[index - 1]! <= 1, `${where}: heading jump ${levels[index - 1]} to ${level}`));
    const present = ids(html);
    assert.equal(new Set(present).size, present.length, `${where}: unique ids`);
    for (const match of html.matchAll(/aria-(?:labelledby|describedby)="([^"]+)"/g)) assert.ok(present.includes(match[1]!), `${where}: ${match[1]} resolves`);
    assert.ok(/<section [^>]*aria-labelledby="st-pl-h-/.test(html), `${where}: the screen is a labelled region`);
    for (const input of html.matchAll(/<input\b[^>]*>/g)) {
      const before = html.slice(0, input.index!);
      assert.ok(before.lastIndexOf("<label") > before.lastIndexOf("</label>"), `${where}: an input sits inside a label`);
    }
    assert.ok(/<p [^>]*role="status"/.test(html), `${where}: one polite status line`);
    if (screen.errorCode) assert.ok(/role="alert"/.test(html), `${where}: an error is announced`);
    else assert.ok(!/role="alert"/.test(html), `${where}: no error, no alert`);
  }
});

test("ids stay unique when different screens share one page (the fixture gallery)", () => {
  const seen = new Map<string, string>();
  for (const { where, screen } of planningScreens()) {
    const key = JSON.stringify(screen);
    for (const id of ids(markup(screen)).filter(item => item.startsWith("st-pl-"))) {
      const owner = seen.get(id);
      assert.ok(owner === undefined || owner === key, `${where} reuses ${id}`);
      seen.set(id, key);
    }
  }
});

test("rendering is deterministic: the same screen gives the same markup, and the screen file reads no clock, timer or randomness", () => {
  for (const { screen } of planningScreens()) assert.equal(markup(screen), markup(screen));
  assert.ok(!/\bMath\.random\b|\bDate\b|\bperformance\.now\b|\bsetTimeout\b|\bsetInterval\b|\brequestAnimationFrame\b|\brandomUUID\b/.test(tsx.replace(/\/\/.*$/gm, "")));
});

test("ST-04: the Director is non-billable, shows the same job on reload, promises no time and no image", () => {
  const html = markup(GOLDEN_SCREENS["ST-04"]!), visible = text(html);
  assert.ok(visible.includes("Preparing three creative directions") && visible.includes("No artwork credits used"));
  assert.ok(html.includes('data-st-job="mock-director-job-1"') && visible.includes("a reload shows the same job"));
  assert.ok(visible.includes("No images are made at this step") && !/\b\d+\s*(seconds?|minutes?|hours?)\b/i.test(visible), "no invented time");
  assert.ok(html.includes('role="group" aria-label="Planning activity"'));
  assert.deepEqual(controls(html).map(control => control.action), ["resume"]);
});

test("ST-04: quota reached keeps the brief, shows no running job, never prints a retry time", () => {
  const quota = byLabel("Quota reached");
  const html = markup(quota), visible = text(html);
  assert.ok(visible.includes("Planning allowance used for now") && visible.includes("Your brief is saved") && html.includes('data-st-recovery="director_quota_reached"'));
  assert.ok(!html.includes("data-st-job") && !visible.includes("Planning job"), "no job is shown as running");
  assert.ok(visible.includes("Your brief"), "the brief stays visible");
  const withTime = changed(quota, { recovery: { ...(quota.recovery as Record<string, unknown>), retryEligibleAtIso: "2099-07-07T07:07:00.000Z" } });
  assert.ok(!markup(withTime).includes("2099") && !markup(withTime).includes("7:07"), "a retry time in the projection is never rendered");
});

test("ST-05: a draft shows exactly three numbered directions, no approval hash, and says approval charges nothing", () => {
  const html = markup(GOLDEN_SCREENS["ST-05"]!), visible = text(html);
  assert.equal(count(html, 'data-st-direction="'), 3);
  for (const n of [1, 2, 3]) assert.ok(visible.includes(`Direction ${n} of 3`), `numbered ${n}`);
  assert.ok(html.includes('data-st-plan="draft"') && visible.includes("Draft plan") && visible.includes("Plan revision"));
  assert.ok(!visible.includes("Approval hash") && !visible.includes("Approved plan") && !html.includes("a".repeat(64)), "a draft never names a hash or an approved version");
  assert.ok(visible.includes("Approving does not charge you") && visible.includes("Concept slots do not exist until then") && visible.includes("One new concept is made for each approved direction"));
  assert.deepEqual(controls(html).map(control => control.action), ["approve_plan"]);
  assert.equal(controls(html)[0]!.label, "Approve these three directions");
});

test("ST-05: an approved plan names its version, revision, time and hash, and offers the next step instead of approval", () => {
  const draft = GOLDEN_SCREENS["ST-05"] as unknown as { plan: { directions: unknown } };
  const approved = changed(GOLDEN_SCREENS["ST-05"]!, {
    plan: { kind: "approved", planVersionId: "mock-plan-v1", approvedPlanRevision: 3, briefVersionId: "mock-brief-1", approvalHash: "b".repeat(64), approvedAt: "2000-01-01T00:00:00.000Z", directions: draft.plan.directions, conceptSlots: [] },
    availableActions: ["inspect_quote"],
  });
  const html = markup(approved), visible = text(html);
  assert.ok(html.includes('data-st-plan="approved"') && visible.includes("Approval hash") && html.includes("b".repeat(64)) && visible.includes("Approved revision 3"));
  assert.ok(visible.includes("2000-01-01 00:00 UTC"));
  assert.deepEqual(controls(html).map(control => control.action), ["inspect_quote"]);
  assert.equal(count(html, 'data-st-direction="'), 3);
});

test("ST-05: a new draft revision after an edit shows its revision, and a lost concept route shows a notice and keeps the plan", () => {
  assert.ok(text(markup(byLabel("New draft plan, no approval hash"))).includes("Plan revision 2"));
  const html = markup(byLabel("Plan review while concepts are unavailable")), visible = text(html);
  assert.ok(html.includes('data-st-capability="concept"') && visible.includes("Concept creation is not available right now") && visible.includes("plan stays saved"));
  assert.equal(count(html, 'data-st-direction="'), 3);
});

test("ST-06: two separate offers with exact counts, a zero-credit preview, a direction choice and no forced promo path", () => {
  const html = markup(GOLDEN_SCREENS["ST-06"]!), visible = text(html);
  assert.equal(count(html, 'data-st-offer="'), 2);
  assert.ok(html.includes('data-st-offer="promo"') && html.includes('data-st-offer="package"'));
  assert.ok(visible.includes("1 free preview") && visible.includes("0 customer credits") && visible.includes("not a final print file"));
  assert.ok(visible.includes("3 new concepts + up to 2 refinements") && visible.includes("Final rendering is sold separately"));
  assert.ok(visible.includes("not offset against it") && visible.includes("a physical garment is not guaranteed"));
  assert.equal(count(html, 'type="radio"'), 3, "one radio per direction");
  assert.ok(/<fieldset[^>]*>\s*<legend>/.test(html));
  assert.deepEqual(controls(html).map(control => control.action).sort(), ["authorize_promo", "inspect_quote"]);
  assert.equal(controls(html).find(control => control.action === "inspect_quote")!.label, "Continue to the package quote");
  for (const row of ["Concept creation", "Qualified Standard final", "Digital art export", "Garment production"]) assert.ok(visible.includes(row), row);
  assert.ok(visible.includes("mock-region"));
});

test("ST-06: an already used preview disables the claim with its reason, and the paid offer stays open", () => {
  const html = markup(byLabel("Second device: already used")), visible = text(html);
  assert.ok(visible.includes("Already used") && html.includes('data-st-error="PROMO_ALREADY_USED"'));
  const claim = controls(html).find(control => control.action === "authorize_promo")!;
  assert.ok(claim.disabled && claim.describedBy, "claim is disabled with a reason");
  assert.ok(!controls(html).find(control => control.action === "inspect_quote")!.disabled, "the paid package is not blocked");
  assert.ok(!/type="radio"/.test(html), "no direction picker when the claim is not offered");
});

test("ST-07: a delivered preview is labelled a preview, shows a zero-credit receipt and never offsets the paid concept", () => {
  const html = markup(GOLDEN_SCREENS["ST-07"]!), visible = text(html);
  assert.ok(html.includes('data-st-delivered="true"') && visible.includes("Preview saved") && visible.includes("Preview, not a final print file"));
  assert.ok(visible.includes("Settled 0 credits") && visible.includes("not offset against it") && visible.includes("never starts a second preview"));
  assert.ok(html.includes("mock-op-promo-1") && html.includes("mock-receipt-promo-1"));
  assert.deepEqual(controls(html).map(control => control.action).sort(), ["inspect_quote", "open_support"]);
});

test("ST-07: an unknown or unsaved outcome is never shown as delivered, keeps the claim held and offers support", () => {
  for (const label of ["Promo under review, claim held", "Persistence under review"]) {
    const html = markup(byLabel(label)), visible = text(html);
    assert.ok(!html.includes("data-st-delivered") && !html.includes("st-pl-preview") && !visible.includes("Preview saved") && !visible.includes("Saved version"), label);
    assert.ok(html.includes('data-st-state="under_review"') && visible.includes("Under review") && /Held for review: 0 credits/.test(visible), label);
    assert.ok(html.includes("data-st-case=") && controls(html).some(control => control.action === "open_support"), `${label}: a case and support`);
  }
  const persistence = markup(byLabel("Persistence under review"));
  assert.ok(persistence.includes('data-st-recovery="promo_artifact_persistence_under_review"') && text(persistence).includes("not shown as delivered"));
});

test("ST-07: in-flight states show their state, no percentage and no saved preview", () => {
  for (const state of ["queued", "running", "artifact_persisting"] as const) {
    const screen = changed(GOLDEN_SCREENS["ST-07"]!, { promoOperation: { state, operationId: "mock-op-promo-1", receipt: { kind: "reserved", quoteId: "mock-quote-promo-1", operationId: "mock-op-promo-1", receiptId: "mock-receipt-promo-1", heldUnits: 0, settledUnits: 0 } } });
    const html = markup(screen);
    assert.ok(html.includes(`data-st-state="${state}"`) && !html.includes("data-st-delivered") && !html.includes("st-pl-preview") && !/\d\s*%/.test(text(html)), state);
  }
});

test("ST-08: the quote shows outputs, exclusions, sample-amount labels, wallet before and after, expiry, per-use rights and terms before the consent and the buttons", () => {
  const html = markup(GOLDEN_SCREENS["ST-08"]!), visible = text(html);
  assert.ok(visible.includes("Three new concepts, one for each approved direction") && visible.includes("Up to two optional guided refinements"));
  for (const excluded of ["Standard final render", "Premium final render", "Digital art export", "A personalized garment", "Printing", "Shipping"]) assert.ok(visible.includes(excluded), `excluded: ${excluded}`);
  assert.ok(visible.includes("Final rendering is sold separately"));
  assert.ok(count(html, "st-pl-sample") >= 3 && visible.includes(STUDIO_MOCK_FRAME.amount), "sample amount labels");
  assert.ok(visible.includes("Available now") && visible.includes("Available after you authorize") && visible.includes("Reserved") && visible.includes("Held for review"));
  assert.ok(html.includes('data-st-wallet="covers"') && /Quote expires.*2000-01-01 01:00 UTC/.test(visible));
  assert.ok(html.includes('data-st-use="digital_art_export"') && html.includes('data-st-use="personalized_garment"') && visible.includes("Commercial use permitted") && visible.includes("Region mock-region"));
  assert.ok(visible.includes("Terms this quote refers to") && visible.includes("mock-terms-not-approved") && visible.includes(STUDIO_MOCK_FRAME.terms));
  assert.equal(count(html, ">Concept "), 3, "three directions are mapped one to one");
  const at = (needle: string) => html.indexOf(needle);
  assert.ok(at('aria-label="Quote"') < at('aria-label="Wallet before and after"') && at('aria-label="Wallet before and after"') < at('aria-label="Downstream uses"')
    && at('aria-label="Downstream uses"') < at('aria-label="Terms"') && at('aria-label="Terms"') < at('aria-label="Consent"') && at('aria-label="Consent"') < at('data-st-action="authorize_bundle"'), "disclosures come before the consent and the button");
  assert.ok(/type="checkbox" required/.test(html) && visible.includes("I have read the quote"));
  assert.ok(html.includes('data-st-can-authorize="true"'));
  assert.deepEqual(controls(html).map(control => control.action).sort(), ["authorize_bundle", "inspect_quote"]);
});

test("ST-08: insufficient credits keep the quote readable, disable authorization with the reason and never auto top up", () => {
  const html = markup(byLabel("Insufficient sample wallet")), visible = text(html);
  assert.ok(html.includes('data-st-wallet="short"') && visible.includes("Not enough to authorize") && html.includes('data-st-can-authorize="false"'));
  const authorize = controls(html).find(control => control.action === "authorize_bundle")!;
  assert.ok(authorize.disabled && authorize.describedBy, "authorize is disabled with a reason");
  assert.ok(visible.includes("does not cover this package") && visible.includes("A top-up never authorizes a package by itself"));
});

test("ST-08: an expired or stale quote disables authorization and says what to do", () => {
  for (const label of ["Quote expired", "Quote stale after revocation"]) {
    const html = markup(byLabel(label)), visible = text(html);
    assert.ok(html.includes('data-st-can-authorize="false"') && controls(html).find(control => control.action === "authorize_bundle")!.disabled, label);
    assert.ok(/expired|changed/.test(visible), `${label}: reason`);
    assert.ok(html.includes("data-st-error="), `${label}: alert`);
  }
});

test("ST-08: when no quote is offered there is no price, no consent box and no authorize control, and the reason and support remain", () => {
  for (const label of ["Quote not offered", "Quote not offered, concept route unavailable", "Downstream use unavailable", "Rights not eligible"]) {
    const html = markup(byLabel(label)), visible = text(html);
    assert.ok(visible.includes("No package quote is offered right now"), label);
    assert.ok(!html.includes('type="checkbox"') && !html.includes("authorize_bundle") && !html.includes("data-st-quote"), `${label}: nothing to authorize`);
    assert.deepEqual(controls(html).map(control => control.action), ["open_support"], label);
    assert.ok(html.includes("data-st-error="), `${label}: reason announced`);
  }
  const lost = markup(byLabel("Quote not offered, concept route unavailable"));
  assert.ok(lost.includes('data-st-recovery="concept_route_unavailable"') && lost.includes('data-st-capability="concept"'));
});

test("skeleton: busy, no percentage, no claim of progress", () => {
  const html = render(createElement(PlanningSkeleton));
  assert.ok(html.includes('aria-busy="true"') && html.includes('data-st-skeleton="planning"') && !/\d\s*%/.test(text(html)));
});

test("stylesheet: only .st-pl selectors, role variables only, no sticky or fixed bar, no import, no colour literal, no important", () => {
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
  assert.deepEqual(selectors.filter(selector => !selector.startsWith(".st-pl")), []);
  assert.deepEqual([...variables].filter(name => !["--surface", "--panel", "--foreground", "--muted", "--rule", "--control", "--focus", "--selected", "--on-selected"].includes(name)), []);
  assert.ok(!/position\s*:\s*(sticky|fixed)|@import|!important|#[0-9a-f]{3,8}\b|rgba?\(|\bdata-brand\b|memeskins/i.test(bare));
  assert.ok(/prefers-reduced-motion/.test(bare) && /min-height\s*:\s*4[48]px/.test(bare), "reduced motion and a 44px or larger target");
});

test("source: a presentational screen file with no stylesheet import, no client code, no network and no form", () => {
  const code = tsx.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.ok(!/\.css["']/.test(code) && !/["']use client["']/.test(tsx) && !/\buse(State|Effect|Ref|Reducer|Memo|Callback|Transition)\b/.test(code));
  assert.ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|<form\b|<a\b|dangerouslySetInnerHTML|\beval\b|new Function/.test(code));
  const specifiers = [...code.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map(match => match[1]);
  assert.deepEqual(specifiers.sort(), ["../../lib/spec-copy", "../types", "@vynvori/contracts", "react"].sort());
});
