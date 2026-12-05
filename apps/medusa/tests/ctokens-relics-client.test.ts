// ADR-0029 P3: relics merchant client tests, against a synthetic fake relics (no network
// beyond 127.0.0.1, no real values).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { inspect } from "node:util";
import { RELICS_CLIENT_ROUTES, RelicsClient, type RelicsClientConfig, relicsAuthorizationId } from "../src/modules/ctokens/relics-client";
import { classifyRelicsFailure, RELICS_PINNED_REFUSALS, RelicsClientError, type RelicsOperation, type RelicsResult } from "../src/modules/ctokens/relics-errors";
import {
  FakeRelics,
  SYNTHETIC_ACCOUNT,
  SYNTHETIC_CLIENT_ID,
  SYNTHETIC_CLIENT_SECRET,
  SYNTHETIC_OTHER_ACCOUNT,
  SYNTHETIC_TREASURY,
} from "./ctokens/fake-relics";

const TIMEOUT_MS = 1_000; // the smallest timeout the client accepts (RELICS_TIMEOUT_MIN_MS)

async function withRelics(run: (relics: FakeRelics, client: RelicsClient) => Promise<void>, config: Partial<RelicsClientConfig> = {}) {
  const relics = await new FakeRelics().start();
  try {
    const client = new RelicsClient({ baseUrl: relics.url, clientId: SYNTHETIC_CLIENT_ID, clientSecret: SYNTHETIC_CLIENT_SECRET, timeoutMs: TIMEOUT_MS, ...config });
    await run(relics, client);
  } finally {
    await relics.stop();
  }
}

function value<T>(result: RelicsResult<T>): T {
  if (!result.ok) assert.fail(`expected success, got ${result.error.message}`);
  return result.value;
}

function failure<T>(result: RelicsResult<T>): RelicsClientError {
  if (result.ok) assert.fail("expected a failure");
  return result.error;
}

const authorizeInput = (overrides: Partial<Parameters<RelicsClient["authorize"]>[0]> = {}) => ({
  accountId: SYNTHETIC_ACCOUNT,
  amount: 2900,
  merchantReference: "vyn:SYNTHETIC_session_1:2900",
  ...overrides,
});

test("unset or invalid configuration closes the client and makes no call", async () => {
  const relics = await new FakeRelics().start();
  try {
    const complete = { baseUrl: relics.url, clientId: SYNTHETIC_CLIENT_ID, clientSecret: SYNTHETIC_CLIENT_SECRET, timeoutMs: TIMEOUT_MS };
    const cases: Array<[RelicsClientConfig, string]> = [
      [{}, "config_missing"],
      [{ ...complete, baseUrl: undefined }, "config_missing"],
      [{ ...complete, baseUrl: "" }, "config_missing"],
      [{ ...complete, clientId: undefined }, "config_missing"],
      [{ ...complete, clientSecret: "" }, "config_missing"],
      [{ ...complete, timeoutMs: 0 }, "config_invalid"],
      [{ ...complete, timeoutMs: 999 }, "config_invalid"],
      [{ ...complete, timeoutMs: 60_001 }, "config_invalid"],
      [{ ...complete, timeoutMs: 2 ** 31 }, "config_invalid"],
      [{ ...complete, timeoutMs: 1.5 }, "config_invalid"],
      [{ ...complete, baseUrl: "http://relics.example.invalid" }, "config_invalid"],
      [{ ...complete, baseUrl: "ftp://relics.example.invalid" }, "config_invalid"],
      [{ ...complete, baseUrl: "https://user:pass@relics.example.invalid" }, "config_invalid"],
      [{ ...complete, baseUrl: "https://relics.example.invalid/?a=1" }, "config_invalid"],
      [{ ...complete, baseUrl: "not a url" }, "config_invalid"],
      [{ ...complete, clientId: "has space" }, "config_invalid"],
    ];
    for (const [config, reason] of cases) {
      const client = new RelicsClient(config);
      assert.equal(client.isOpen, false);
      for (const result of [
        await client.readCtokensRate(),
        await client.readCtokensBalance(SYNTHETIC_ACCOUNT),
        await client.authorize(authorizeInput()),
        await client.capture(relicsAuthorizationId(SYNTHETIC_CLIENT_ID, "x"), { settlementReference: "s" }),
        await client.reverse(relicsAuthorizationId(SYNTHETIC_CLIENT_ID, "x"), { reversalReference: "r" }),
        await client.refund(relicsAuthorizationId(SYNTHETIC_CLIENT_ID, "x"), { refundReference: "f", amount: 1 }),
      ]) {
        const error = failure(result);
        assert.equal(error.kind, "config_closed");
        assert.equal(error.reason, reason);
        assert.equal(error.called, false);
      }
    }
    assert.equal(relics.requests.length, 0);
    assert.equal(new RelicsClient(complete).isOpen, true);
    assert.equal(new RelicsClient({ ...complete, timeoutMs: undefined }).isOpen, true, "an unset timeout is the 15 s default");
    assert.equal(new RelicsClient({ ...complete, timeoutMs: 60_000 }).isOpen, true);
    assert.equal(new RelicsClient({ ...complete, baseUrl: "https://relics.example.invalid/base/" }).isOpen, true);
  } finally {
    await relics.stop();
  }
});

test("invalid input is refused before any call", async () => {
  await withRelics(async (relics, client) => {
    const id = relicsAuthorizationId(SYNTHETIC_CLIENT_ID, "ref");
    const results = [
      await client.readCtokensBalance("not-hex"),
      await client.readCtokensBalance("0123456789ABCDEF01234567"),
      await client.authorize(authorizeInput({ accountId: "0123456789abcdef0123456" })),
      await client.authorize(authorizeInput({ amount: 0 })),
      await client.authorize(authorizeInput({ amount: -5 })),
      await client.authorize(authorizeInput({ amount: 12.5 })),
      await client.authorize(authorizeInput({ amount: Number.MAX_SAFE_INTEGER + 1 })),
      await client.authorize(authorizeInput({ merchantReference: "" })),
      await client.authorize(authorizeInput({ merchantReference: "has space" })),
      await client.authorize(authorizeInput({ merchantReference: "x".repeat(201) })),
      await client.authorize(authorizeInput({ notes: "x".repeat(501) })),
      await client.authorize(authorizeInput({ statementDescriptor: "line\nbreak" })),
      await client.capture("../../admin", { settlementReference: "s" }),
      await client.capture(id, { settlementReference: "" }),
      await client.reverse("pay_auth_a/b", { reversalReference: "r" }),
      await client.refund(id, { refundReference: "f", amount: 0 }),
      await client.refund(id, { refundReference: "f", amount: 1.1 }),
    ];
    for (const result of results) {
      const error = failure(result);
      assert.equal(error.kind, "refused");
      assert.equal(error.reason, "invalid_request");
      assert.equal(error.called, false);
    }
    assert.equal(relics.requests.length, 0);
  });
});

test("authorize sends the documented body once and parses the hold strictly", async () => {
  await withRelics(async (relics, client) => {
    const result = value(await client.authorize(authorizeInput({ orderId: "SYNTHETIC_order_1", notes: "synthetic note" })));
    assert.equal(relics.calls("authorize"), 1);
    const sent = JSON.parse(relics.requests[0]?.body ?? "{}");
    assert.deepEqual(sent, {
      clientId: SYNTHETIC_CLIENT_ID,
      clientSecret: SYNTHETIC_CLIENT_SECRET,
      accountId: SYNTHETIC_ACCOUNT,
      amount: 2900,
      relicType: "ctokens",
      merchantReference: "vyn:SYNTHETIC_session_1:2900",
      orderId: "SYNTHETIC_order_1",
      notes: "synthetic note",
    });
    assert.equal(relics.requests[0]?.headers["content-type"], "application/json");
    assert.equal(result.authorization.authorizationId, relicsAuthorizationId(SYNTHETIC_CLIENT_ID, "vyn:SYNTHETIC_session_1:2900"));
    assert.equal(result.authorization.status, "active");
    assert.equal(result.authorization.alreadyProcessed, false);
    assert.deepEqual(result.matchesRequest, { amount: true, accountId: true });
  });
});

test("an authorize replay with another amount or account is reported, not hidden", async () => {
  await withRelics(async (_relics, client) => {
    value(await client.authorize(authorizeInput()));
    const replayAmount = value(await client.authorize(authorizeInput({ amount: 3900 })));
    assert.equal(replayAmount.authorization.alreadyProcessed, true);
    assert.deepEqual(replayAmount.matchesRequest, { amount: false, accountId: true });
    const replayAccount = value(await client.authorize(authorizeInput({ accountId: SYNTHETIC_OTHER_ACCOUNT })));
    assert.deepEqual(replayAccount.matchesRequest, { amount: true, accountId: false });
  });
});

test("capture settles once; the same capture again replays without a second debit", async () => {
  await withRelics(async (relics, client) => {
    const { authorization } = value(await client.authorize(authorizeInput()));
    const first = value(await client.capture(authorization.authorizationId, { settlementReference: "vyn:capture:SYNTHETIC_session_1" }));
    assert.equal(first.status, "confirmed");
    assert.equal(first.amountCaptured, 2900);
    assert.equal(first.settlementUserId, SYNTHETIC_TREASURY);
    const again = value(await client.capture(authorization.authorizationId, { settlementReference: "vyn:capture:SYNTHETIC_session_1" }));
    assert.deepEqual(again, first);
    assert.equal(relics.debits, 1);
    assert.equal(relics.balances.get(SYNTHETIC_ACCOUNT), 5000 - 2900);
    const conflict = failure(await client.capture(authorization.authorizationId, { settlementReference: "vyn:capture:other" }));
    assert.equal(conflict.kind, "refused");
    assert.equal(conflict.reason, "capture_conflict");
    assert.equal(relics.debits, 1);
  });
});

test("insufficient funds at authorize and at capture are refusals", async () => {
  await withRelics(async (relics, client) => {
    const big = failure(await client.authorize(authorizeInput({ amount: 999_999, merchantReference: "vyn:SYNTHETIC_big:999999" })));
    assert.equal(big.kind, "refused");
    assert.equal(big.reason, "insufficient_funds");
    const { authorization } = value(await client.authorize(authorizeInput()));
    relics.balances.set(SYNTHETIC_ACCOUNT, 10); // another debit path ignored the soft hold
    const capture = failure(await client.capture(authorization.authorizationId, { settlementReference: "s1" }));
    assert.equal(capture.kind, "refused");
    assert.equal(capture.reason, "insufficient_funds");
    assert.equal(relics.debits, 0);
  });
});

test("reversal releases a hold, replays as already processed, and is refused after capture", async () => {
  await withRelics(async (_relics, client) => {
    const held = value(await client.authorize(authorizeInput())).authorization;
    const released = value(await client.reverse(held.authorizationId, { reversalReference: "vyn:reverse:SYNTHETIC_session_1" }));
    assert.equal(released.status, "released");
    assert.equal(released.amountReleased, 2900);
    const again = value(await client.reverse(held.authorizationId, { reversalReference: "vyn:reverse:SYNTHETIC_session_1" }));
    assert.equal(again.alreadyProcessed, true);
    assert.equal(again.amountReleased, undefined);
    const captured = value(await client.authorize(authorizeInput({ merchantReference: "vyn:SYNTHETIC_session_2:2900" }))).authorization;
    value(await client.capture(captured.authorizationId, { settlementReference: "s2" }));
    const refused = failure(await client.reverse(captured.authorizationId, { reversalReference: "r2" }));
    assert.equal(refused.reason, "authorization_not_reversible");
  });
});

test("refunds add up, replay by reference, and over-refund and paid-out are refusals", async () => {
  await withRelics(async (relics, client) => {
    const held = value(await client.authorize(authorizeInput())).authorization;
    const notCaptured = failure(await client.refund(held.authorizationId, { refundReference: "vyn:refund:early", amount: 100 }));
    assert.equal(notCaptured.reason, "not_captured");
    value(await client.capture(held.authorizationId, { settlementReference: "s1" }));
    const first = value(await client.refund(held.authorizationId, { refundReference: "vyn:refund:SYNTHETIC_key_1", amount: 1000 }));
    assert.equal(first.totalRefunded, 1000);
    assert.equal(first.remainingCaptured, 1900);
    const replay = value(await client.refund(held.authorizationId, { refundReference: "vyn:refund:SYNTHETIC_key_1", amount: 1000 }));
    assert.deepEqual(replay, first);
    const second = value(await client.refund(held.authorizationId, { refundReference: "vyn:refund:SYNTHETIC_key_2", amount: 1900 }));
    assert.equal(second.totalRefunded, 2900);
    assert.equal(second.remainingCaptured, 0);
    const over = failure(await client.refund(held.authorizationId, { refundReference: "vyn:refund:SYNTHETIC_key_3", amount: 1 }));
    assert.equal(over.reason, "over_refund");
    const reused = failure(await client.refund(held.authorizationId, { refundReference: "vyn:refund:SYNTHETIC_key_1", amount: 5 }));
    assert.equal(reused.reason, "reference_conflict");

    const other = value(await client.authorize(authorizeInput({ merchantReference: "vyn:SYNTHETIC_session_3:500", amount: 500 }))).authorization;
    value(await client.capture(other.authorizationId, { settlementReference: "s3" }));
    const reservation = relics.reservations.get(other.authorizationId);
    assert.ok(reservation);
    reservation.paidOut = true;
    const paidOut = failure(await client.refund(other.authorizationId, { refundReference: "vyn:refund:SYNTHETIC_key_4", amount: 500 }));
    assert.equal(paidOut.kind, "refused");
    assert.equal(paidOut.reason, "paid_out");
  });
});

test("the ctokens rate is read from the public currency list without credentials", async () => {
  await withRelics(async (relics, client) => {
    assert.deepEqual(value(await client.readCtokensRate()), { relicsPerUnit: 100, unitCurrency: "USD" });
    const request = relics.requests[0];
    assert.ok(request);
    assert.equal(request.body, "");
    assert.equal(request.headers.authorization, undefined);
    assert.equal(JSON.stringify(request).includes(SYNTHETIC_CLIENT_SECRET), false);
    relics.ctokensRatio = 50;
    assert.deepEqual(value(await client.readCtokensRate()), { relicsPerUnit: 50, unitCurrency: "USD" });
    relics.ctokensEntries = 0;
    assert.equal(failure(await client.readCtokensRate()).reason, "currency_not_found");
    relics.ctokensEntries = 2;
    assert.equal(failure(await client.readCtokensRate()).kind, "unknown_outcome");
    relics.ctokensEntries = 1;
    relics.ctokensPayoutCurrency = "usd";
    assert.equal(failure(await client.readCtokensRate()).reason, "malformed_response");
  });
});

test("the balance read sends credentials only as a Basic header, never in the URL", async () => {
  await withRelics(async (relics, client) => {
    assert.deepEqual(value(await client.readCtokensBalance(SYNTHETIC_ACCOUNT)), { accountId: SYNTHETIC_ACCOUNT, balance: 5000 });
    const request = relics.requests[0];
    assert.ok(request);
    assert.equal(request.url.includes(SYNTHETIC_CLIENT_SECRET), false);
    assert.equal(request.url.includes(SYNTHETIC_CLIENT_ID), false);
    assert.equal(request.url, `/api/discord/external-currency/balance?userId=${SYNTHETIC_ACCOUNT}&relicType=ctokens`);
    relics.inject("balance", {
      status: 200,
      body: JSON.stringify({
        success: true,
        balance: 1,
        data: { balance: 1, currentBalance: 1, userId: SYNTHETIC_OTHER_ACCOUNT, relicType: "ctokens", currencyKey: "ctokens", currencyLabel: "cTokens", scopeType: "global", scopeId: "global" },
      }),
    });
    assert.equal(failure(await client.readCtokensBalance(SYNTHETIC_ACCOUNT)).reason, "response_mismatch");
    const wrong = new RelicsClient({ baseUrl: relics.url, clientId: SYNTHETIC_CLIENT_ID, clientSecret: "SYNTHETIC-wrong", timeoutMs: TIMEOUT_MS });
    const rejected = failure(await wrong.readCtokensBalance(SYNTHETIC_ACCOUNT));
    assert.equal(rejected.kind, "refused");
    assert.equal(rejected.reason, "client_rejected");
  });
});

test("unknown outcomes: 5xx, timeout, redirect, malformed or mismatched answers, each after exactly one call", async () => {
  const cases: Array<{ name: string; fault?: Parameters<FakeRelics["inject"]>[1]; reason: string; port?: boolean }> = [
    { name: "500", fault: { status: 500, body: JSON.stringify({ success: false, error: "Payment authorization failed" }) }, reason: "server_error" },
    { name: "502 html", fault: { status: 502, body: "<html>bad gateway</html>" }, reason: "server_error" },
    { name: "timeout", fault: { delayMs: TIMEOUT_MS * 3 }, reason: "timeout" },
    { name: "redirect", fault: { redirectTo: "http://127.0.0.1:1/steal" }, reason: "redirect" },
    { name: "200 not json", fault: { status: 200, body: "ok" }, reason: "malformed_response" },
    { name: "200 success false", fault: { status: 200, body: JSON.stringify({ success: false, error: "x" }) }, reason: "malformed_response" },
    { name: "400 unpinned text", fault: { status: 400, body: JSON.stringify({ success: false, error: "Something new from relics" }) }, reason: "unrecognised_refusal" },
    { name: "409 no envelope", fault: { status: 409, body: "conflict" }, reason: "unrecognised_refusal" },
  ];
  for (const testCase of cases) {
    await withRelics(async (relics, client) => {
      relics.inject("authorize", testCase.fault ?? {});
      const error = failure(await client.authorize(authorizeInput()));
      assert.equal(error.kind, "unknown_outcome", testCase.name);
      assert.equal(error.reason, testCase.reason, testCase.name);
      assert.equal(error.called, true);
      assert.equal(relics.calls("authorize"), 1, `${testCase.name}: exactly one call, no retry`);
      assert.equal(relics.requests.length, 1, `${testCase.name}: nothing else was called`);
    });
  }
  // A connection that cannot be made is also unknown: the client cannot tell what happened.
  const closed = new RelicsClient({ baseUrl: "http://127.0.0.1:1", clientId: SYNTHETIC_CLIENT_ID, clientSecret: SYNTHETIC_CLIENT_SECRET, timeoutMs: TIMEOUT_MS });
  const network = failure(await closed.authorize(authorizeInput()));
  assert.equal(network.kind, "unknown_outcome");
  assert.equal(network.reason, "network");
});

test("strict schemas: an extra, missing or mistyped field is an unknown outcome", async () => {
  await withRelics(async (relics, client) => {
    const good = value(await client.authorize(authorizeInput())).authorization;
    const variants: unknown[] = [
      { ...good, surprise: true },
      { ...good, amount: "2900" },
      { ...good, amount: 29.5 },
      { ...good, status: "mystery" },
      (({ createdAt: _createdAt, ...rest }) => rest)(good),
      { ...good, authorizationId: relicsAuthorizationId(SYNTHETIC_CLIENT_ID, "another") },
      { ...good, clientId: "someone_else" },
      { ...good, relicType: "gift-gold" },
    ];
    for (const data of variants) {
      relics.inject("authorize", { status: 200, body: JSON.stringify({ success: true, data }) });
      const error = failure(await client.authorize(authorizeInput()));
      assert.equal(error.kind, "unknown_outcome");
      assert.ok(error.reason === "malformed_response" || error.reason === "response_mismatch");
    }
    relics.inject("authorize", { status: 200, body: JSON.stringify({ success: true, data: good, extra: 1 }) });
    assert.equal(failure(await client.authorize(authorizeInput())).reason, "malformed_response");
  });
});

test("a capture answer that is not confirmed, or for another reference, is an unknown outcome", async () => {
  await withRelics(async (relics, client) => {
    const held = value(await client.authorize(authorizeInput())).authorization;
    const captured = value(await client.capture(held.authorizationId, { settlementReference: "s1" }));
    for (const data of [{ ...captured, status: "active" }, { ...captured, settlementReference: "s2" }, { ...captured, amountCaptured: 1 }]) {
      relics.inject("capture", { status: 200, body: JSON.stringify({ success: true, data }) });
      assert.equal(failure(await client.capture(held.authorizationId, { settlementReference: "s1" })).reason, "response_mismatch");
    }
  });
});

test("every pinned relics text classifies as its refusal; 401 is a refusal by status", () => {
  const samples: Record<string, string> = {
    "^Amount exceeds client authorization limit of \\d+$": "Amount exceeds client authorization limit of 5000",
    "^Insufficient available relics\\. Available: -?[0-9.e+-]+, Requested: \\d+$": "Insufficient available relics. Available: 12.5, Requested: 2900",
    "^Authorization cannot be captured from status [a-z_]+$": "Authorization cannot be captured from status released",
    "^Authorization cannot be reversed from status [a-z_]+$": "Authorization cannot be reversed from status confirmed",
  };
  let rows = 0;
  for (const [operation, matchers] of Object.entries(RELICS_PINNED_REFUSALS) as Array<[RelicsOperation, (typeof RELICS_PINNED_REFUSALS)[RelicsOperation]]>) {
    for (const matcher of matchers) {
      const text = typeof matcher.text === "string" ? matcher.text : (samples[matcher.text.source] ?? "Reservation was already confirmed by a different client");
      const error = classifyRelicsFailure(operation, matcher.status, text);
      assert.equal(error.kind, "refused", `${operation} ${text}`);
      assert.equal(error.reason, matcher.reason, `${operation} ${text}`);
      // The same text on another status is not trusted.
      assert.equal(classifyRelicsFailure(operation, matcher.status === 404 ? 400 : 404, text).kind === "refused", false);
      rows++;
    }
  }
  assert.equal(rows, 49);
  for (const operation of ["authorize", "capture", "reversal", "refund", "balance"] as const) {
    const error = classifyRelicsFailure(operation, 401, "anything Portal says");
    assert.equal(error.kind, "refused");
    assert.equal(error.reason, "client_rejected");
  }
  assert.equal(classifyRelicsFailure("capture", 500, "Insufficient relics to confirm reservation").kind, "unknown_outcome");
  assert.equal(classifyRelicsFailure("capture", 400, "Reservation already processed with status released").kind, "unknown_outcome");
  assert.equal(classifyRelicsFailure("authorize", 400, "Insufficient available relics. Available: 12, Requested: 1 extra").kind, "unknown_outcome");
});

test("credentials never appear in errors, their JSON, or an inspected client", async () => {
  await withRelics(async (relics, client) => {
    relics.inject("authorize", { status: 500, body: JSON.stringify({ success: false, error: `leak ${SYNTHETIC_CLIENT_SECRET}` }) });
    const error = failure(await client.authorize(authorizeInput()));
    for (const rendered of [error.message, String(error), JSON.stringify(error), inspect(error, { depth: 5 }), inspect(client, { depth: 5, showHidden: true }), JSON.stringify(client)]) {
      assert.equal(rendered.includes(SYNTHETIC_CLIENT_SECRET), false, rendered);
    }
    // The secret is sent only in POST bodies and in the balance read's Basic header.
    value(await client.readCtokensBalance(SYNTHETIC_ACCOUNT));
    for (const request of relics.requests) assert.equal(request.url.includes(SYNTHETIC_CLIENT_SECRET), false);
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === "node_modules" || name === ".medusa" || name === ".next" || name === "dist") return [];
    return statSync(path).isDirectory() ? sourceFiles(path) : /\.(ts|tsx|js|mjs|cjs)$/.test(name) ? [path] : [];
  });
}

test("static: no relics admin key, no logging, one fetch site, no retry, only the listed routes", () => {
  const root = join(__dirname, "..", "..", "..");
  const adminKey = ["RELICS", "API", "SECRET", "KEY"].join("_");
  for (const dir of ["apps", "packages", "services", "scripts"]) {
    for (const file of sourceFiles(join(root, dir))) {
      assert.equal(readFileSync(file, "utf8").includes(adminKey), false, `${file} names the relics admin key`);
    }
  }
  const moduleDir = join(__dirname, "..", "src", "modules", "ctokens");
  const sources = sourceFiles(moduleDir).map((file) => readFileSync(file, "utf8"));
  const all = sources.join("\n");
  assert.equal(/\bconsole\./.test(all), false, "the ctokens module never logs");
  assert.equal(/\bretry\b|\bsetTimeout\b|\bsetInterval\b|\bwhile\s*\(/i.test(all.replace(/no retry|No retry|never retried|Never retried|is no retry/g, "")), false);
  assert.equal((all.match(/this\.#transport\(/g) ?? []).length, 1, "exactly one network call site");
  assert.deepEqual(
    Object.values(RELICS_CLIENT_ROUTES).map((route) => `${route.method} ${route.path}`),
    [
      "GET /api/relics/currencies",
      "GET /api/discord/external-currency/balance",
      "POST /api/relics/payment-authorizations",
      "POST /api/relics/payment-authorizations/{authorizationId}/capture",
      "POST /api/relics/payment-authorizations/{authorizationId}/reversal",
      "POST /api/relics/payment-authorizations/{authorizationId}/refund",
    ],
  );
  assert.equal(/\/api\/(checkout|relics\/(transfer|system-transfer|app-transfer|delegated-transfer|confirm|reserve|release|gift-codes|exchange))/.test(all), false, "no credit, transfer or checkout route");
});

test("a redirect is never followed, so credentials never reach another host", async () => {
  const target = await new FakeRelics().start();
  try {
    await withRelics(async (relics, client) => {
      relics.inject("capture", { redirectTo: `${target.url}/api/relics/payment-authorizations/x/capture` });
      const error = failure(await client.capture(relicsAuthorizationId(SYNTHETIC_CLIENT_ID, "r"), { settlementReference: "s" }));
      assert.equal(error.reason, "redirect");
      assert.equal(target.requests.length, 0);
    });
  } finally {
    await target.stop();
  }
});
