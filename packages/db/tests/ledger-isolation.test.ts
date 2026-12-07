import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { featureDefaults } from "@vynvori/shared/public";
import * as ledgerCore from "../src/ledger-core";
import * as ledgerMigrations from "../src/ledger-migrations";
import * as ledgerQuotes from "../src/ledger-quotes";
import * as ledgerPromo from "../src/ledger-promo";
import * as ledgerReservations from "../src/ledger-reservations";
import * as ledgerEntitlements from "../src/ledger-entitlements";
import * as ledgerSettlement from "../src/ledger-settlement";
import * as ledgerEvidence from "../src/ledger-evidence";
import * as ledgerInvariants from "../src/ledger-invariants";
import * as ledgerHoldResolution from "../src/ledger-hold-resolution";
import * as ledgerReadPorts from "../src/ledger-read-ports";
import { holdReservation, settleReservation } from "../src/ledger-settlement";
import { authorizeQuote, recordWorkflowRef, releaseReservation } from "../src/ledger-reservations";
import { issueQuote, renewQuote } from "../src/ledger-quotes";
import { dropLedger, freshLedger, ledgerTarget, registerSyntheticGrantSource, syntheticProfileWithWallet, grantSyntheticCredits } from "./ledger-fixture";
import { consent, currentPricePolicy, eligibilityPort, issueTestQuote, releaseEvidence } from "./ledger-reservation-fixture";

// ADR-0021 D13: W1 ships a library plus schema, not a feature. No database needed; this test always runs.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "coverage", "docs", "tests", "output"]);
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name), info = statSync(path);
    if (info.isDirectory()) walk(path, out); else if (/\.(ts|tsx|mts|js|mjs|cjs|json)$/.test(name) && !/\.test\.[tj]s$/.test(name)) out.push(path);
  }
  return out;
}
const ledgerSources = new Set(["packages/db/src/ledger-core.ts", "packages/db/src/ledger-migrations.ts", "packages/db/src/ledger-quotes.ts", "packages/db/src/ledger-promo.ts", "packages/db/src/ledger-reservations.ts", "packages/db/src/ledger-settlement.ts", "packages/db/src/ledger-evidence.ts", "packages/db/src/ledger-entitlements.ts", "packages/db/src/ledger-invariants.ts", "packages/db/src/ledger-hold-resolution.ts", "packages/db/src/ledger-read-ports.ts"]);
// M8a SA10d (founder decision D13 option A, 2026-12-07): exactly ONE app file may compose the ledger, and only through the read-only `ledger-read-ports` module. Pinned by the SA10d test below.
const LEDGER_COMPOSITION_FILE = "apps/web/src/server/support-ledger-ports.ts";
const files = ["apps", "packages", "services", "scripts"].flatMap(dir => { try { return walk(join(root, dir)); } catch { return []; } });

test("no app or non-test module imports the ledger (D13)", () => {
  assert.ok(files.length > 20, "scanner found the repository sources");
  const importer = /(@vynvori\/db\/ledger|\bledger-core\b|\bledger-migrations\b|\/ledger-(?:quotes|reservations|settlement|evidence|entitlements|promo|invariants|hold-resolution|read-ports))/;
  const offenders = files.map(f => relative(root, f)).filter(f => !ledgerSources.has(f) && f !== LEDGER_COMPOSITION_FILE && importer.test(readFileSync(join(root, f), "utf8")));
  // The only permitted mention outside the ledger sources is the package.json exports map that publishes the subpaths.
  assert.deepEqual(offenders.filter(f => f !== "packages/db/package.json"), []);
  const apps = files.map(f => relative(root, f)).filter(f => f.startsWith("apps/"));
  assert.ok(apps.length > 0, "scanner found app sources");
  assert.deepEqual(apps.filter(f => f !== LEDGER_COMPOSITION_FILE && /@vynvori\/db\/ledger|vynvori_ledger/.test(readFileSync(join(root, f), "utf8"))), [], "nothing under apps/ touches the ledger except the one allow-listed composition file (D13 option A)");
});

test("packages/db/src exports no numeric constants and nothing that mints or registers credits", () => {
  for (const [name, module] of Object.entries({ ledgerCore, ledgerMigrations, ledgerQuotes, ledgerPromo, ledgerReservations, ledgerSettlement, ledgerEvidence, ledgerEntitlements, ledgerInvariants, ledgerHoldResolution })) {
    for (const [key, value] of Object.entries(module)) {
      assert.ok(typeof value !== "number" && typeof value !== "bigint", `${name}.${key} must not be a numeric constant`);
      assert.doesNotMatch(key, /mint|synthetic|testing|register.*source|price|rate|package/i, `${name}.${key}`);
    }
  }
  const src = join(root, "packages/db/src");
  for (const file of readdirSync(src).filter(f => f.endsWith(".ts"))) {
    const text = readFileSync(join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(text, /export\s+const\s+\w+\s*(?::[^=]+)?=\s*-?\d/, `${file} exports a numeric constant`);
  }
  assert.ok(!readdirSync(src).some(f => /ledger-testing/.test(f)), "no ledger-testing style module in src/");
});

test("ledger-core exposes exactly the reviewed API (a new export, e.g. another minting path, must be added here deliberately)", () => {
  assert.deepEqual(Object.keys(ledgerCore).sort(), ["LedgerBusinessRejection", "LedgerError", "PERSISTABLE_REJECTION_CODES", "appendGrantEntry", "assertPositiveUnits", "canonicalRequestHash", "classifyCommitFailure", "classifyStatementFailure", "ensureWallet", "getWalletSummary", "parseSafeUnits", "runDefinerCommand", "runLedgerCommand"]);
});

test("ledger-quotes exposes exactly the reviewed API (S3; a new export must be added here deliberately)", () => {
  assert.deepEqual(Object.keys(ledgerQuotes).sort(), ["assessQuoteForAuthorization", "getLatestQuoteVersion", "getQuote", "issueQuote", "renewQuote"]);
});

test("ledger-reservations exposes exactly the reviewed API (S5; no settle, hold, grant or package-transition export)", () => {
  assert.deepEqual(Object.keys(ledgerReservations).sort(), ["authorizeQuote", "getReservation", "recordWorkflowRef", "releaseReservation"]);
});

test("ledger-entitlements exposes exactly the reviewed API (S7: slot and bundle-transition commands; no grant, settle, hold or credit-moving export)", () => {
  assert.deepEqual(Object.keys(ledgerEntitlements).sort(), ["beginBundleClosure", "closeBundleWithForfeiture", "consumeRefinementSlot", "getBundleState", "listBundleEvidence", "markRefinementPending", "markRefinementUnknown", "openRefinements", "recordBundleDelivery", "recordCloseRequest", "recordDeliveryEvent", "reopenBundleAfterUnchargedFinal", "restoreRefinementSlot", "skipRefinementSlot"]);
});

test("ledger-invariants exposes exactly the reviewed API (S8: two read-only checks; no repair, release or resolve export)", () => {
  assert.deepEqual(Object.keys(ledgerInvariants).sort(), ["checkWalletInvariants", "findOrphanedReservations", "orphanFinderPort", "ownerReservationAmounts"]);
});

test("ledger-hold-resolution exposes exactly the reviewed API (SA6: two attested commands and one owner-scoped read; no timer, sweeper, retry, grant or amount)", () => {
  assert.deepEqual(Object.keys(ledgerHoldResolution).sort(), ["getHoldResolution", "recordPromoReconciliationDecision", "resolveReservationHold"]);
});

test("ledger-settlement and ledger-evidence expose exactly the reviewed API (S6; nothing resolves a hold or grants; SA10 adds the one internal vendor-cost read by operation id)", () => {
  assert.deepEqual(Object.keys(ledgerSettlement).sort(), ["holdReservation", "settleReservation"]);
  assert.deepEqual(Object.keys(ledgerEvidence).sort(), ["readVendorCostByOperation", "recordVendorCostEvidence"]);
});

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
test("S6 vendor-cost isolation (static): only ledger-evidence.ts writes or reads vendor_cost_evidence, and it touches no other ledger table", () => {
  for (const file of dbSrcFiles()) {
    const code = stripComments(readFileSync(join(root, "packages/db/src", file), "utf8"));
    if (file === "ledger-evidence.ts") {
      assert.match(code, /INSERT\s+INTO\s+\$\{S\}\.vendor_cost_evidence\b/, "ledger-evidence.ts itself inserts the evidence");
      assert.doesNotMatch(code, /\b(wallets|ledger_entries|credit_reservations|ledger_commands|ledger_authorizations|ledger_packages|ledger_quotes|promo_claims)\b/, "evidence code never names another ledger table");
      assert.doesNotMatch(code, /runLedgerCommand|FOR\s+UPDATE|\bBEGIN\b|UPDATE\s|DELETE\s/i, "evidence code takes no wallet lock, opens no command and never updates or deletes");
      continue;
    }
    // S8: the read-only checker names the table exactly once, in its trigger manifest (it verifies the append-only guards exist), and never selects from it.
    assert.doesNotMatch(file === "ledger-invariants.ts" ? code.replace('...immutable("vendor_cost_evidence"),', "") : code, /vendor_cost/i, `${file} never touches vendor-cost evidence`);
  }
});

test("S6 (as amended by SA6): settle and hold entries are written only by ledger-settlement.ts, and ONLY ledger-hold-resolution.ts names reconciliation_hold, as the one source state of the attested resolution", () => {
  for (const file of dbSrcFiles()) {
    const code = stripComments(readFileSync(join(root, "packages/db/src", file), "utf8"));
    // S8: ledger-invariants.ts is the one READ-ONLY module that must NAME these states and entry kinds (D14: held bucket and hold-state orphans).
    // It is exempt from the two patterns below only because it is proven write-free by the next test; every other file is unchanged.
    if (file === "ledger-invariants.ts") continue;
    if (file !== "ledger-settlement.ts") assert.doesNotMatch(code, /'(settle|hold)'\s*,/, `${file} writes no settle or hold entry`);
    // SA6 (migration 0012): the ONE edge out of reconciliation_hold is the attested resolution; its library module is the single file that names the state
    // (it only READS it as a precondition; the state moves in the database). Every other module still names it nowhere.
    if (file === "ledger-hold-resolution.ts") {
      assert.deepEqual([...code.matchAll(/reconciliation_hold/g)].length, 1, "named exactly once, as a precondition read");
      assert.doesNotMatch(code, /\b(INSERT|UPDATE|DELETE)\b|SET\s+state|setTimeout|setInterval|\bsleep\b|\bretry\b/i, "the resolution module writes nothing itself and has no timer or retry");
      continue;
    }
    assert.doesNotMatch(code, /reconciliation_hold/, `${file}: no code path reads or leaves reconciliation_hold except the attested resolution (SA6)`);
  }
  for (const key of Object.keys(ledgerSettlement)) assert.doesNotMatch(key, /resolve|unhold|remedy|refund|release/i, key);
});

test("S8: ledger-invariants.ts is write-free (static): no DML, DDL, lock, advisory lock or command, and every SQL statement starts with SELECT or WITH", () => {
  const code = stripComments(readFileSync(join(root, "packages/db/src/ledger-invariants.ts"), "utf8"));
  assert.doesNotMatch(code, /\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|COPY|VACUUM|ANALYZE|REINDEX|REFRESH|CALL|DO|LISTEN|NOTIFY|DISCARD|RESET|SET\s+(LOCAL|SESSION|ROLE)|COMMIT)\b(?=\s+[A-Za-z_"'(])(?!\s+(?:of|from)\b)/, "no write verb followed by an operand");
  // The duplicate-key re-derivation groups by the idempotency key to COUNT duplicates; that one fragment is allowed and nothing ever selects the key.
  const withoutCount = code.replace("GROUP BY scope, idempotency_key HAVING count(*) > 1", "");
  assert.doesNotMatch(withoutCount, /FOR\s+(UPDATE|SHARE|NO\s+KEY)|pg_advisory|pg_sleep|set_config\('(?:role|session_authorization|session_replication_role|default_transaction_read_only|transaction_read_only)|runLedgerCommand|appendGrantEntry|idempotency_key|workflow_ref\s*(?:=|,)/i);
  const direct = [...code.matchAll(/\.query\(\s*"([^"]*)"/g)].map(m => m[1]!.trim());
  for (const statement of direct) assert.match(statement, /^(SELECT |BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY$|ROLLBACK$)/, statement.slice(0, 60));
  const templates = [...code.matchAll(/`([^`]*)`/g)].map(m => m[1]!.trim()).filter(t => /\b(SELECT|INSERT|UPDATE|DELETE|WITH)\b/.test(t));
  assert.ok(templates.length >= 12 && direct.length >= 3, "scanner found the statements");
  for (const statement of templates) assert.match(statement, /^(SELECT|WITH)\b/, statement.slice(0, 60));
  // Case-insensitive on every SQL statement (direct strings and templates), so lowercase DML or a data-modifying CTE cannot hide.
  for (const statement of [...direct, ...templates]) assert.doesNotMatch(statement.replace(/'[^']*'/g, "''"), /\b(insert|update|delete|truncate|create|alter|drop|grant|revoke|copy|call|do|commit|lock|merge|vacuum|reindex|refresh|discard|listen|notify)\b/i, statement.slice(0, 60));
  assert.match(code, /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/);
  for (const key of Object.keys(ledgerInvariants)) assert.doesNotMatch(key, /repair|fix|release|resolve|settle|hold|grant|write|mutate/i, key);
});

// ADR-0021 S3 addendum A4: BINDING for every future step. All command kinds implemented anywhere under packages/db/src.
const KNOWN_LEDGER_COMMAND_KINDS = ["grant_credits", "quote_issue", "quote_renew", "promo_claim", "promo_outcome", "reservation_authorize", "reservation_dispatch", "reservation_release", "reservation_settle", "reservation_hold",
  "refinement_skip", "refinement_restore", "refinement_pending", "refinement_unknown", "refinement_consume", "bundle_record_delivery", "bundle_open_refinements", "bundle_begin_closure", "bundle_close", "bundle_reopen", "reservation_hold_resolve", "promo_claim_decision"];
const dbSrcFiles = () => readdirSync(join(root, "packages/db/src")).filter(f => f.endsWith(".ts"));

test("ledger-promo exposes exactly the reviewed API (S4; a new export must be added here deliberately)", () => {
  assert.deepEqual(Object.keys(ledgerPromo).sort(), ["claimPromo", "getPromoClaim", "markPromoOutcome"]);
});

test("A4(2): every commandKind literal under packages/db/src is a registered command kind (S5/S6 must register theirs here)", () => {
  const found = new Set<string>();
  for (const file of dbSrcFiles()) {
    const text = readFileSync(join(root, "packages/db/src", file), "utf8");
    for (const match of text.matchAll(/commandKind:\s*["']([a-z][a-z0-9_]{0,63})["']/g)) found.add(match[1]!);
  }
  assert.ok(found.size > 0, "scanner found at least one commandKind literal");
  for (const kind of found) assert.ok(KNOWN_LEDGER_COMMAND_KINDS.includes(kind), `unregistered command kind: ${kind}`);
});

test("A4(3): INSERT INTO the quote tables appears only in ledger-quotes.ts", () => {
  const pattern = /INSERT\s+INTO\s+\S*ledger_quote(?:s|_allocations|_lineages)\b/i;
  for (const file of dbSrcFiles()) {
    const text = readFileSync(join(root, "packages/db/src", file), "utf8");
    if (file === "ledger-quotes.ts") { assert.match(text, pattern, "ledger-quotes.ts should itself insert into the quote tables"); continue; }
    assert.doesNotMatch(text, pattern, file);
  }
});

test("A4(3) for S5 (S10): no TypeScript file inserts into the authorization, package, reservation or command tables, or updates reservations; the five commands are definer function calls", () => {
  const write = /(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+\S*(?:ledger_authorizations|ledger_packages|credit_reservations)\b/i;
  const commandInsert = /INSERT\s+INTO\s+\S*ledger_commands\b/i;
  for (const file of dbSrcFiles()) {
    const code = stripComments(readFileSync(join(root, "packages/db/src", file), "utf8"));
    assert.doesNotMatch(code, write, `${file}: S10 moved every S5/S6 write behind the definer command functions`);
    if (/credit_reservations/.test(code)) assert.doesNotMatch(code, /SET\s+(state|workflow_ref)\b/i, `${file}: no TypeScript writes a reservation state or dispatch marker`);
    // Command rows of the five definer kinds are written by the definer functions only; ledger-core.ts writes the command rows of the other kinds.
    if (file !== "ledger-core.ts") assert.doesNotMatch(code, commandInsert, `${file}: only ledger-core.ts inserts command rows`);
  }
  const core = stripComments(readFileSync(join(root, "packages/db/src/ledger-core.ts"), "utf8"));
  assert.match(core, /FROM \$\{S\}\.\$\{fn\}\(/, "runDefinerCommand calls the function by name");
  assert.match(core, /DEFINER_FUNCTIONS|ledger_command_authorize/, "the reviewed function names are listed in ledger-core.ts");
  for (const [file, fn] of [["ledger-reservations.ts", "ledger_command_authorize"], ["ledger-reservations.ts", "ledger_command_dispatch"], ["ledger-reservations.ts", "ledger_command_release"], ["ledger-settlement.ts", "ledger_command_settle"], ["ledger-settlement.ts", "ledger_command_hold"],
    ["ledger-hold-resolution.ts", "ledger_command_resolve_hold"], ["ledger-hold-resolution.ts", "ledger_command_record_promo_decision"]] as const) {
    assert.match(readFileSync(join(root, "packages/db/src", file), "utf8"), new RegExp(`"${fn}"`), `${file} calls ${fn}`);
  }
});

test("A4(1) for S10: every definer command function takes the wallet lock first, through ledger_command_begin, before touching a reservation or any other ledger table", () => {
  const sql = readFileSync(join(root, "packages/db/ledger-migrations/0008_definer_commands.sql"), "utf8");
  assert.match(sql, /PERFORM 1 FROM vynvori_ledger\.wallets w WHERE w\.user_id = p_user_id FOR UPDATE;/, "ledger_command_begin locks the wallet row");
  for (const fn of ["authorize", "dispatch", "release", "settle", "hold"]) {
    const start = sql.indexOf(`CREATE FUNCTION vynvori_ledger.ledger_command_${fn}(`);
    assert.ok(start >= 0, fn);
    const next = sql.indexOf("CREATE FUNCTION", start + 10);
    const body = sql.slice(start, next === -1 ? undefined : next);
    const begin = body.indexOf("vynvori_ledger.ledger_command_begin(");
    assert.ok(begin >= 0, `${fn} calls ledger_command_begin`);
    const before = body.slice(0, begin).replace(/--.*$/gm, "");
    assert.doesNotMatch(before, /\b(?:FROM|INTO|UPDATE)\s+vynvori_ledger\./i, `${fn} reads or writes no ledger table before the wallet lock`);
  }
});

test("A4(1) for SA6: both attested command functions take the wallet lock first, through ledger_command_begin, before reading a reservation, claim or resolution", () => {
  const sql = readFileSync(join(root, "packages/db/ledger-migrations/0012_hold_resolution.sql"), "utf8");
  for (const fn of ["resolve_hold", "record_promo_decision"]) {
    const start = sql.indexOf(`CREATE FUNCTION vynvori_ledger.ledger_command_${fn}(`);
    assert.ok(start >= 0, fn);
    const next = sql.indexOf("CREATE FUNCTION", start + 10);
    const body = sql.slice(start, next === -1 ? undefined : next);
    const begin = body.indexOf("vynvori_ledger.ledger_command_begin(");
    assert.ok(begin >= 0, `${fn} calls ledger_command_begin`);
    assert.doesNotMatch(body.slice(0, begin).replace(/--.*$/gm, ""), /\b(?:FROM|INTO|UPDATE)\s+vynvori_ledger\./i, `${fn} reads or writes no ledger table before the wallet lock`);
  }
});

test("A4(3) for S7: INSERT INTO the package-event and slot-event tables appears only in ledger-entitlements.ts, and no TypeScript anywhere updates a package or slot", () => {
  const insert = /INSERT\s+INTO\s+\S*(?:ledger_package_events|refinement_slot_events|refinement_slots)\b/i, update = /UPDATE\s+\S*(?:ledger_packages|refinement_slots|ledger_package_events|refinement_slot_events)\b/i;
  for (const file of dbSrcFiles()) {
    const text = readFileSync(join(root, "packages/db/src", file), "utf8");
    if (file === "ledger-entitlements.ts") {
      assert.deepEqual([...text.matchAll(/INSERT\s+INTO\s+\S*?(ledger_package_events|refinement_slot_events|refinement_slots)\b/gi)].map(m => m[1]), ["refinement_slot_events", "ledger_package_events"], "only the two insert-only event tables are written; state and the slot rows are written by the 0007 definers");
      continue;
    }
    assert.doesNotMatch(text, insert, file);
  }
  for (const file of dbSrcFiles()) assert.doesNotMatch(readFileSync(join(root, "packages/db/src", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""), update, `${file} writes no package or slot state`);
  const entitlements = readFileSync(join(root, "packages/db/src/ledger-entitlements.ts"), "utf8");
  assert.doesNotMatch(entitlements, /(INSERT\s+INTO|UPDATE)\s+\S*(ledger_entries|wallets|credit_reservations)\b|appendGrantEntry/i, "refinements and package transitions write no ledger entry, no wallet bucket and no reservation");
});

test("A4(1): every ledger command locks the wallet row FOR UPDATE before touching any other ledger table",{ skip: ledgerTarget.skip }, async () => {
  assert.ok(ledgerTarget.url, "CI_REQUIRE_PG_TESTS=1 requires M7_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const client = await freshLedger("isolation");
  try {
    const log: string[] = [];
    const spyDb = {
      query: (text: string, values?: unknown[]) => { log.push(text.trim()); return client.query(text, values); },
      acquire: async () => ({
        query: (text: string, values?: unknown[]) => { log.push(text.trim()); return client.query(text, values); },
        release: () => undefined,
      }),
    };
    const WALLET_LOCK = /^SELECT 1 FROM vynvori_ledger\.wallets WHERE user_id = \$1 FOR UPDATE$/;
    // Scoped to the command's own transaction (after BEGIN/SET LOCAL), per the A4 wording: ensureWallet's own
    // upsert runs as a separate statement before BEGIN and is not part of this invariant.
    const firstLedgerStatement = () => {
      const beginIndex = log.findIndex(q => /^BEGIN$/i.test(q));
      const after = beginIndex === -1 ? log : log.slice(beginIndex + 1);
      return after.find(q => /^(SELECT|INSERT|UPDATE|DELETE)\b/i.test(q));
    };

    // S10: the five definer commands run as ONE function call as the first in-transaction statement; the wallet lock is the function's own first
    // statement (ledger_command_begin), proven statically by the A4(1) for S10 test above.
    const definerCall = (fn: string) => new RegExp(`^SELECT out_command_id, out_outcome, out_rejection_code, out_replayed FROM vynvori_ledger\\.${fn}\\(`);
    const source = await registerSyntheticGrantSource(client);
    const user = await syntheticProfileWithWallet(client);

    log.length = 0;
    await grantSyntheticCredits(spyDb, { userId: user, grantSourceId: source, sourceRef: "lock-order-grant", units: 1 });
    assert.match(firstLedgerStatement() ?? "", WALLET_LOCK, "grant_credits");

    const promoView = (quoteId: string, quoteVersionId: string, offsetMs: number) => ({
      quoteId, quoteVersionId, issuedAt: new Date(Date.now() + offsetMs).toISOString(), expiresAt: new Date(Date.now() + offsetMs + 3_600_000).toISOString(),
      pricePolicyVersion: "lock-order-pv", capabilitySnapshotId: "lock-order-cap", creditsQuoted: 0, maxHoldUnits: 0,
      wallet: { unit: "credits", availableUnits: 0, reservedUnits: 0, heldForReviewUnits: 0, snapshotAt: new Date(Date.now() + offsetMs).toISOString(), walletRevision: "0" },
      consentTextVersion: "lock-order-ctv", included: [], excluded: [],
      authorizationHint: { quoteId, checkedAt: new Date(Date.now() + offsetMs).toISOString(), canAuthorize: false, reasonCodes: [], quoteVersionId },
      offerKind: "promo_single_preview" as const, directionId: "lock-order-direction", finalRenderIncludedInThisPurchase: false, physicalGarmentIncluded: false,
    });

    log.length = 0;
    await issueQuote(spyDb, { userId: user, quoteView: promoView("lock-order-quote", "lock-order-quote-v1", 0), modelRef: "lock-order-model", allocations: [], idempotencyKey: "lock-order-issue-key-0001" });
    assert.match(firstLedgerStatement() ?? "", WALLET_LOCK, "quote_issue");

    log.length = 0;
    await renewQuote(spyDb, { userId: user, quoteId: "lock-order-quote", expectedLatestVersionNo: 1, quoteView: promoView("lock-order-quote", "lock-order-quote-v2", 1), modelRef: "lock-order-model", allocations: [], idempotencyKey: "lock-order-renew-key-0001" });
    assert.match(firstLedgerStatement() ?? "", WALLET_LOCK, "quote_renew");

    // S5 commands: authorize (customer), dispatch and release (system) all take the wallet lock first.
    await grantSyntheticCredits(spyDb, { userId: user, grantSourceId: source, sourceRef: "lock-order-funds", units: 100 });
    const quoteVersionId = await issueTestQuote(spyDb, user, "final", "lock-order-final");
    let bundleReservations: Awaited<ReturnType<typeof authorizeQuote>>["reservations"] = [];
    const originalPackageId = await bundlePackage();
    log.length = 0;
    const authorized = await authorizeQuote(spyDb, { userId: user, quoteVersionId, idempotencyKey: "lock-order-authorize-0001", consent: consent(), originalPackageId, now: new Date(), pricePolicy: currentPricePolicy, eligibility: eligibilityPort() });
    assert.match(firstLedgerStatement() ?? "", definerCall("ledger_command_authorize"), "reservation_authorize");
    const reservation = authorized.reservations[0]!;
    log.length = 0;
    await recordWorkflowRef(spyDb, { userId: user, component: "lock-order", reservationId: reservation.reservationId, workflowRef: "wf/lock-order-1", idempotencyKey: "lock-order-dispatch-0001" });
    assert.match(firstLedgerStatement() ?? "", definerCall("ledger_command_dispatch"), "reservation_dispatch");
    log.length = 0;
    await releaseReservation(spyDb, { userId: user, component: "lock-order", reservationId: reservation.reservationId, evidence: releaseEvidence(reservation.operationId), idempotencyKey: "lock-order-release-0001" });
    assert.match(firstLedgerStatement() ?? "", definerCall("ledger_command_release"), "reservation_release");

    // S6 commands: settle and hold (system) take the wallet lock first, on two dispatched bundle reservations.
    const [toSettle, toHold] = bundleReservations;
    for (const [i, r] of [toSettle!, toHold!].entries()) await recordWorkflowRef(spyDb, { userId: user, component: "lock-order", reservationId: r.reservationId, workflowRef: `wf/lock-order-s6-${i}`, idempotencyKey: `lock-order-s6-dispatch-${i}` });
    log.length = 0;
    await settleReservation(spyDb, { userId: user, component: "lock-order", reservationId: toSettle!.reservationId, evidence: { transition: "settle", operationId: toSettle!.operationId, evidenceKind: "persisted_delivered", evidenceRef: "lock-order-settle", hasVerifiedManifestHash: true, ownerAndRightsVerified: true }, idempotencyKey: "lock-order-settle-0001" });
    assert.match(firstLedgerStatement() ?? "", definerCall("ledger_command_settle"), "reservation_settle");
    log.length = 0;
    await holdReservation(spyDb, { userId: user, component: "lock-order", reservationId: toHold!.reservationId, evidence: { transition: "hold", operationId: toHold!.operationId, evidenceKind: "outcome_unknown", evidenceRef: "lock-order-hold", reason: "outcome_unknown" }, idempotencyKey: "lock-order-hold-0001" });
    assert.match(firstLedgerStatement() ?? "", definerCall("ledger_command_hold"), "reservation_hold");

    async function bundlePackage() {
      const bundle = await issueTestQuote(spyDb, user, "bundle", "lock-order-bundle");
      const authorizedBundle = await authorizeQuote(spyDb, { userId: user, quoteVersionId: bundle, idempotencyKey: "lock-order-bundle-auth-01", consent: consent(), now: new Date(), pricePolicy: currentPricePolicy, eligibility: eligibilityPort() });
      bundleReservations = authorizedBundle.reservations;
      return authorizedBundle.packageId!;
    }
  } finally { await client.end().catch(() => undefined); await dropLedger("isolation"); }
});

test("no source module can register a grant source or write the grant-source registry", () => {
  const src = join(root, "packages/db/src");
  for (const file of readdirSync(src).filter(f => f.endsWith(".ts"))) {
    const text = readFileSync(join(src, file), "utf8");
    assert.doesNotMatch(text, /(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+\S*ledger_grant_sources/i, file);
    // S8: the read-only checker DETECTS a role/database override of this setting; its single detection pattern is the only permitted mention anywhere in src/.
    const scanned = file === "ledger-invariants.ts" ? text.replace("'^(session_replication_role|row_security)='", "") : text;
    assert.doesNotMatch(scanned, /session_replication_role|DISABLE\s+TRIGGER|SECURITY\s+DEFINER/i, file);
  }
  assert.ok(!Object.keys(ledgerCore).some(key => /registerGrantSource|addGrantSource/i.test(key)));
});

test("every feature flag still defaults to false", () => {
  assert.ok(Object.keys(featureDefaults).length > 0);
  for (const [flag, value] of Object.entries(featureDefaults)) assert.equal(value, false, flag);
});

test("SA10d (D13 option A): ONE allow-listed app file composes the ledger, only through the read-only ledger-read-ports module, and that module can read three things and write nothing", () => {
  const composition = stripComments(readFileSync(join(root, LEDGER_COMPOSITION_FILE), "utf8"));
  // Every import syntax: static (either quote), `export ... from`, dynamic `import(`, `require(` and `import "x"`.
  const specifiers = (text: string) => [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(["'`])([^"'`]+)\1/g)].map(m => m[2]!);
  const importedModules = specifiers(composition);
  assert.deepEqual([...importedModules].sort(), ["@vynvori/db/ledger-read-ports", "server-only"], "the composition file's only import specifiers, by any syntax");
  assert.deepEqual(importedModules.filter(m => /ledger/.test(m)), ["@vynvori/db/ledger-read-ports"], "the composition file imports exactly one ledger module");
  assert.doesNotMatch(composition, /vynvori_ledger|credit_reservations|ledger_entries|vendor_cost|\.query\(/, "the composition file names no ledger table and runs no SQL");
  // Nothing else under apps/ imports the composition file except the support runtime (the one caller).
  const callers = files.map(f => relative(root, f)).filter(f => f.startsWith("apps/") && /support-ledger-ports/.test(readFileSync(join(root, f), "utf8")) && f !== LEDGER_COMPOSITION_FILE);
  assert.deepEqual(callers, ["apps/web/src/server/support-runtime.ts"], "only the support runtime composes it");
  // The read-ports module is named by no other file in the repository (any path style) except its own test, the composition file, the exports map and the isolation test.
  const namers = files.map(f => relative(root, f)).filter(f => /ledger-read-ports/.test(readFileSync(join(root, f), "utf8"))).sort();
  assert.deepEqual(namers, [LEDGER_COMPOSITION_FILE, "packages/db/package.json", "packages/db/src/ledger-read-ports.ts"].sort().filter(f => namers.includes(f)), "nothing else names the read-ports module");
  assert.ok(namers.includes(LEDGER_COMPOSITION_FILE) && namers.includes("packages/db/package.json"), "the scanner found the composition file and the exports map");
  assert.deepEqual(Object.keys(ledgerReadPorts), ["connectLedgerReadPorts"], "the read-ports module exports exactly one function");
  const code = stripComments(readFileSync(join(root, "packages/db/src/ledger-read-ports.ts"), "utf8"));
  assert.deepEqual(specifiers(code).sort(), ["./ledger-evidence", "./ledger-invariants", "pg"], "only the two read-only adapter modules and the driver are imported, by any syntax");
  assert.doesNotMatch(code, /\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|SELECT|runLedgerCommand|runDefinerCommand|\.query\(|\.connect\()/i, "the module runs no SQL itself and calls no ledger command");
  assert.match(code, /default_transaction_read_only=on/, "each connection is read-only by session setting");
  assert.doesNotMatch(code, /vynvori_ledger|credit_reservations|ledger_entries|wallets|vendor_cost/, "it names no ledger table");
});
