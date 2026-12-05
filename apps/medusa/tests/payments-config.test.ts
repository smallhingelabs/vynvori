// ADR-0029 P1: payment configuration parser, the commerce-payments contracts and their pins. Synthetic values only.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  CtokensPaymentDataV1Schema,
  CardPaymentDataV1Schema,
  PAYMENT_DATA_KEY,
  PAYMENT_TENDERS,
  PaymentDataV1Schema,
  RELICS_ERROR_KINDS as CONTRACT_KINDS,
  RELICS_REFUSAL_REASONS as CONTRACT_REFUSALS,
  RELICS_UNKNOWN_REASONS as CONTRACT_UNKNOWNS,
} from "../../../packages/contracts/src/commerce-payments";
import { RELICS_ERROR_KINDS, RELICS_REFUSAL_REASONS, RELICS_UNKNOWN_REASONS } from "../src/modules/ctokens/relics-errors";
import { inspect } from "node:util";
import { SERVICE_TAG_PATTERN } from "../../../packages/contracts/src/commerce-payments";
import { RELICS_TIMEOUT_DEFAULT_MS, RELICS_TIMEOUT_MAX_MS, RELICS_TIMEOUT_MIN_MS } from "../src/modules/ctokens/relics-client";
import { cardSuffix, ctokensCapWindowStart, isValidStatementSuffix, PAYMENT_BRAND_IDS, PAYMENTS_ENV_KEYS, PaymentsConfigError, parsePaymentsConfig, SERVICE_TAG } from "../src/payments/config";

// Stripe-shaped SYNTHETIC values are assembled at runtime so no key-shaped literal sits in the repository.
const stripeShaped = (...parts: string[]) => parts.join("_");
const SECRET = stripeShaped("sk", "test", "SYNTHETIC0000000000secret");
const WEBHOOK = stripeShaped("whsec", "SYNTHETIC0000000000hook");
const RELICS_SECRET = "SYNTHETIC-relics-secret-value";
const full = {
  PAYMENTS_STRIPE_SECRET_KEY: SECRET,
  PAYMENTS_STRIPE_WEBHOOK_SECRET: WEBHOOK,
  PAYMENTS_SERVICE_TAG: "synthetic-service",
  PAYMENTS_STRIPE_SUFFIX_VYNVORI: "SYNTHETIC A",
  PAYMENTS_STRIPE_SUFFIX_MEMESKINS: "SYNTHETIC B",
  PAYMENTS_RELICS_BASE_URL: "https://relics.example.invalid",
  PAYMENTS_RELICS_CLIENT_ID: "synthetic_client",
  PAYMENTS_RELICS_CLIENT_SECRET: RELICS_SECRET,
  PAYMENTS_RELICS_TIMEOUT_MS: "5000",
  PAYMENTS_CTOKENS_MAX_PER_ORDER: "100",
  PAYMENTS_CTOKENS_MAX_PER_CUSTOMER_PER_DAY: "200",
};

test("unset closes both tenders; a partial set closes the tender as partial", () => {
  const empty = parsePaymentsConfig({});
  assert.deepEqual(empty, { card: { open: false, reason: "unset" }, ctokens: { open: false, reason: "unset" } });
  assert.deepEqual(parsePaymentsConfig({ PAYMENTS_STRIPE_SECRET_KEY: "", PAYMENTS_RELICS_BASE_URL: "" }), empty, "an empty value is unset");
  for (const key of ["PAYMENTS_STRIPE_SECRET_KEY", "PAYMENTS_STRIPE_WEBHOOK_SECRET", "PAYMENTS_SERVICE_TAG"] as const) {
    const config = parsePaymentsConfig({ ...full, [key]: undefined });
    assert.deepEqual(config.card, { open: false, reason: "partial" }, key);
    assert.equal(config.ctokens.open, true);
  }
  for (const key of ["PAYMENTS_RELICS_BASE_URL", "PAYMENTS_RELICS_CLIENT_ID", "PAYMENTS_RELICS_CLIENT_SECRET", "PAYMENTS_CTOKENS_MAX_PER_ORDER", "PAYMENTS_CTOKENS_MAX_PER_CUSTOMER_PER_DAY"] as const) {
    const config = parsePaymentsConfig({ ...full, [key]: undefined });
    assert.deepEqual(config.ctokens, { open: false, reason: "partial" }, key);
    assert.equal(config.card.open, true);
  }
});

test("a complete configuration opens both tenders with typed values", () => {
  const config = parsePaymentsConfig(full);
  assert.deepEqual(config.card, { open: true, secretKey: SECRET, webhookSecret: WEBHOOK, serviceTag: "synthetic-service", suffixes: { vynvori: "SYNTHETIC A", memeskins: "SYNTHETIC B" } });
  assert.deepEqual(config.ctokens, { open: true, relics: { baseUrl: "https://relics.example.invalid", clientId: "synthetic_client", clientSecret: RELICS_SECRET, timeoutMs: 5000 }, maxPerOrder: 100, maxPerCustomerPerDay: 200, capWindow: "utc_day" });
  assert.ok(Object.isFrozen(config));
});

test("the relics timeout is 1 to 60 seconds, 15 seconds when unset (founder decision 2026-12-05)", () => {
  assert.deepEqual([RELICS_TIMEOUT_MIN_MS, RELICS_TIMEOUT_DEFAULT_MS, RELICS_TIMEOUT_MAX_MS], [1_000, 15_000, 60_000]);
  const timeout = (value: string | undefined) => { const config = parsePaymentsConfig({ ...full, PAYMENTS_RELICS_TIMEOUT_MS: value }); return config.ctokens.open ? config.ctokens.relics.timeoutMs : undefined; };
  assert.equal(timeout(undefined), 15_000, "unset is the default and keeps ctokens open");
  assert.equal(timeout("1000"), 1_000);
  assert.equal(timeout("60000"), 60_000);
  for (const bad of ["999", "60001", "2147483648"]) assert.throws(() => timeout(bad), PaymentsConfigError, bad);
});

test("logging the parsed configuration never prints a secret", () => {
  const config = parsePaymentsConfig(full);
  for (const shown of [JSON.stringify(config), inspect(config, { depth: 10 }), JSON.stringify(config.card), inspect(config.ctokens, { depth: 10 }), String(JSON.stringify({ context: config }))]) {
    for (const secret of [SECRET, WEBHOOK, RELICS_SECRET]) assert.equal(shown.includes(secret), false, shown);
    assert.ok(shown.includes("[redacted]"));
  }
  assert.ok(config.card.open && config.card.secretKey === SECRET, "code that asks for the secret still reads it");
  assert.ok(config.ctokens.open && config.ctokens.relics.clientSecret === RELICS_SECRET);
  assert.ok(config.ctokens.open && Object.isFrozen(config.ctokens.relics) && Object.isFrozen(config.card));
});

test("contracts: the service tag pattern equals the parser's", () => {
  assert.equal(SERVICE_TAG.source, SERVICE_TAG_PATTERN.source);
  assert.equal(SERVICE_TAG.flags, SERVICE_TAG_PATTERN.flags);
});

test("a brand without a suffix, or an unknown brand, gets no suffix, so card refuses for it", () => {
  const config = parsePaymentsConfig({ ...full, PAYMENTS_STRIPE_SUFFIX_MEMESKINS: undefined });
  assert.equal(cardSuffix(config, "vynvori"), "SYNTHETIC A");
  assert.equal(cardSuffix(config, "memeskins"), undefined);
  assert.equal(cardSuffix(config, "other-brand"), undefined);
  assert.equal(cardSuffix(parsePaymentsConfig({ PAYMENTS_STRIPE_SUFFIX_VYNVORI: "SYNTHETIC A" }), "vynvori"), undefined, "no suffix while card is closed");
});

test("malformed values stop startup, naming the key and never the value", () => {
  const cases: Array<[Record<string, string | undefined>, string]> = [
    [{ PAYMENTS_STRIPE_SECRET_KEY: stripeShaped("sk", "live", "SYNTHETIC0000000000secret") }, "PAYMENTS_STRIPE_SECRET_KEY"],
    [{ PAYMENTS_STRIPE_SECRET_KEY: stripeShaped("rk", "live", "SYNTHETIC0000000000secret") }, "PAYMENTS_STRIPE_SECRET_KEY"],
    [{ PAYMENTS_STRIPE_SECRET_KEY: stripeShaped("pk", "test", "SYNTHETIC0000000000") }, "PAYMENTS_STRIPE_SECRET_KEY"],
    [{ PAYMENTS_STRIPE_SECRET_KEY: ` ${SECRET}` }, "PAYMENTS_STRIPE_SECRET_KEY"],
    [{ PAYMENTS_STRIPE_WEBHOOK_SECRET: "SYNTHETIC-not-whsec" }, "PAYMENTS_STRIPE_WEBHOOK_SECRET"],
    [{ PAYMENTS_SERVICE_TAG: "has space" }, "PAYMENTS_SERVICE_TAG"],
    [{ PAYMENTS_SERVICE_TAG: "-leading" }, "PAYMENTS_SERVICE_TAG"],
    [{ PAYMENTS_STRIPE_SUFFIX_OTHERBRAND: "SYNTHETIC" }, "PAYMENTS_STRIPE_SUFFIX_OTHERBRAND"],
    [{ PAYMENTS_STRIPE_SUFFIX_vynvori: "SYNTHETIC" }, "PAYMENTS_STRIPE_SUFFIX_vynvori"],
    [{ PAYMENTS_STRIPE_SUFFIX_VYNVORI: "X".repeat(23) }, "PAYMENTS_STRIPE_SUFFIX_VYNVORI"],
    [{ PAYMENTS_STRIPE_SUFFIX_VYNVORI: "12345" }, "PAYMENTS_STRIPE_SUFFIX_VYNVORI"],
    [{ PAYMENTS_STRIPE_SUFFIX_VYNVORI: "SYN*THETIC" }, "PAYMENTS_STRIPE_SUFFIX_VYNVORI"],
    [{ PAYMENTS_STRIPE_SUFFIX_VYNVORI: "SYN'THETIC" }, "PAYMENTS_STRIPE_SUFFIX_VYNVORI"],
    [{ PAYMENTS_STRIPE_SUFFIX_VYNVORI: "SYNTHÉTIC" }, "PAYMENTS_STRIPE_SUFFIX_VYNVORI"],
    [{ PAYMENTS_RELICS_BASE_URL: "http://relics.example.invalid" }, "PAYMENTS_RELICS_BASE_URL"],
    [{ PAYMENTS_RELICS_BASE_URL: "https://u:p@relics.example.invalid" }, "PAYMENTS_RELICS_BASE_URL"],
    [{ PAYMENTS_RELICS_BASE_URL: "not a url" }, "PAYMENTS_RELICS_BASE_URL"],
    [{ PAYMENTS_RELICS_CLIENT_ID: "has space" }, "PAYMENTS_RELICS_CLIENT_ID"],
    [{ PAYMENTS_RELICS_CLIENT_SECRET: `${RELICS_SECRET}\n` }, "PAYMENTS_RELICS_CLIENT_SECRET"],
    [{ PAYMENTS_RELICS_TIMEOUT_MS: "0" }, "PAYMENTS_RELICS_TIMEOUT_MS"],
    [{ PAYMENTS_RELICS_TIMEOUT_MS: "1.5" }, "PAYMENTS_RELICS_TIMEOUT_MS"],
    [{ PAYMENTS_RELICS_TIMEOUT_MS: "999" }, "PAYMENTS_RELICS_TIMEOUT_MS"],
    [{ PAYMENTS_RELICS_TIMEOUT_MS: "60001" }, "PAYMENTS_RELICS_TIMEOUT_MS"],
    [{ PAYMENTS_RELICS_TIMEOUT_MS: "2147483648" }, "PAYMENTS_RELICS_TIMEOUT_MS"],
    [{ PAYMENTS_RELICS_TIMEOUT_MS: "5000000000" }, "PAYMENTS_RELICS_TIMEOUT_MS"],
    [{ PAYMENTS_RELICS_CLIENT_ID: "synthetic:client" }, "PAYMENTS_RELICS_CLIENT_ID"],
    [{ PAYMENTS_CTOKENS_MAX_PER_ORDER: "-1" }, "PAYMENTS_CTOKENS_MAX_PER_ORDER"],
    [{ PAYMENTS_CTOKENS_MAX_PER_CUSTOMER_PER_DAY: "1e3" }, "PAYMENTS_CTOKENS_MAX_PER_CUSTOMER_PER_DAY"],
    [{ PAYMENTS_CTOKENS_MAX_PER_ORDER: "99999999999999999" }, "PAYMENTS_CTOKENS_MAX_PER_ORDER"],
    [{ PAYMENTS_CTOKENS_MAX_PER_ORDER: "300", PAYMENTS_CTOKENS_MAX_PER_CUSTOMER_PER_DAY: "200" }, "PAYMENTS_CTOKENS_MAX_PER_ORDER"],
  ];
  for (const [env, key] of cases) {
    assert.throws(() => parsePaymentsConfig(env), (error: unknown) => {
      assert.ok(error instanceof PaymentsConfigError, key);
      assert.equal(error.key, key);
      for (const value of Object.values(env)) if (value && value.length > 4) assert.equal(error.message.includes(value.trim()), false, `${key} message leaks the value`);
      return true;
    }, key);
  }
});

test("Stripe suffix rules", () => {
  for (const ok of ["A", "SYNTHETIC SHOP", "SHOP-2", "X".repeat(22), "a.b"]) assert.equal(isValidStatementSuffix(ok), true, ok);
  for (const bad of ["", " A", "A ", "123", "X".repeat(23), "A<B", "A>B", "A\\B", 'A"B', "A'B", "A*B", "Ä", "A\tB"]) assert.equal(isValidStatementSuffix(bad), false, bad);
});

test("the daily cap window is the UTC calendar day", () => {
  assert.equal(ctokensCapWindowStart(new Date("2026-12-05T23:59:59.999Z")).toISOString(), "2026-12-05T00:00:00.000Z");
  assert.equal(ctokensCapWindowStart(new Date("2026-12-06T00:00:00.000Z")).toISOString(), "2026-12-06T00:00:00.000Z");
});

test("payment brand ids equal the web brand registry keys", () => {
  const source = readFileSync(join(__dirname, "..", "..", "web", "src", "brands", "index.ts"), "utf8");
  const match = /export const BRANDS[^=]*=\s*Object\.freeze\(\{\s*([^}]*)\}\)/.exec(source);
  assert.ok(match, "BRANDS registry found");
  const imported = (match[1] ?? "").split(",").map(part => part.trim()).filter(Boolean);
  const ids = imported.map(name => {
    const brandSource = readFileSync(join(__dirname, "..", "..", "web", "src", "brands", `${name}.ts`), "utf8");
    const id = /\bid:\s*"([a-z][a-z0-9-]{1,30})"/.exec(brandSource);
    assert.ok(id, `${name} declares an id`);
    return id[1];
  });
  assert.deepEqual([...ids].sort(), [...PAYMENT_BRAND_IDS].sort());
});

test("env key names are the ones Root allocated in .env.example", () => {
  const example = readFileSync(join(__dirname, "..", "..", "..", ".env.example"), "utf8");
  for (const key of Object.values(PAYMENTS_ENV_KEYS)) {
    const name = key.endsWith("_") ? `${key}<BRAND>` : key;
    assert.ok(example.includes(`# ${name}=`), `${name} is a commented key in .env.example`);
  }
});

test("contracts: the relics error classes in Medusa equal the contract copies", () => {
  assert.deepEqual([...RELICS_ERROR_KINDS], [...CONTRACT_KINDS]);
  assert.deepEqual([...RELICS_REFUSAL_REASONS], [...CONTRACT_REFUSALS]);
  assert.deepEqual([...RELICS_UNKNOWN_REASONS], [...CONTRACT_UNKNOWNS]);
});

test("contracts: tender set, data key and strict provider data shapes with no secret fields", () => {
  assert.deepEqual([...PAYMENT_TENDERS], ["card", "ctokens"]);
  assert.equal(PAYMENT_DATA_KEY, "vynvori");
  const card = { schemaVersion: "payments-card.v1", tender: "card", brand: "vynvori", service: "SYNTHETIC_service", cartId: "cart_SYNTHETIC", paymentCollectionId: "pay_col_SYNTHETIC", sessionId: "payses_SYNTHETIC", statementDescriptorSuffix: "SYNTHETIC A" };
  const ctokens = { schemaVersion: "payments-ctokens.v1", tender: "ctokens", brand: "memeskins", sessionId: "payses_SYNTHETIC", accountId: "0123456789abcdef01234567", amountCtokens: 2900, rate: { relicsPerUnit: 100, unitCurrency: "USD" }, merchantReference: "vyn:payses_SYNTHETIC:2900" };
  assert.ok(CardPaymentDataV1Schema.safeParse(card).success);
  assert.ok(CtokensPaymentDataV1Schema.safeParse(ctokens).success);
  assert.equal(PaymentDataV1Schema.parse(ctokens).tender, "ctokens");
  for (const bad of [{ ...card, secretKey: "x" }, { ...card, brand: "Bad Brand" }, { ...card, statementDescriptorSuffix: "X".repeat(23) }, { ...ctokens, accountId: "0123456789ABCDEF01234567" }, { ...ctokens, amountCtokens: 29.5 }, { ...ctokens, amountCtokens: 0 }, { ...ctokens, clientSecret: "x" }, { ...ctokens, tender: "card" }]) {
    assert.equal(PaymentDataV1Schema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  const shapeKeys = [...Object.keys(CardPaymentDataV1Schema.shape), ...Object.keys(CtokensPaymentDataV1Schema.shape)];
  assert.equal(shapeKeys.some(key => /secret|password|api_?key|access_?token|bearer|credential/i.test(key)), false);
});

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

test("the test-only probe provider is never registered by product code", () => {
  const medusa = join(__dirname, "..");
  for (const file of [join(medusa, "medusa-config.ts"), ...files(join(medusa, "src"))]) {
    const text = readFileSync(file, "utf8");
    assert.equal(/vynprobe|payments-surface|probe-provider/.test(text), false, `${file} references the probe provider`);
  }
});
