import test from "node:test";
import assert from "node:assert/strict";
import { connectLedgerReadPorts } from "../src/ledger-read-ports";

// M8a SA10d: connection validation of the read-only ledger composition. No database needed; the real-role behaviour (each port works, none can do another's read, a write fails)
// is the last subtest of ledger-read-adapters.test.ts and counts only from CI's db-integration job. A pool never connects until it is used, so these tests open no socket.
test("nothing configured gives no port and a close that does nothing", async () => {
  const ports = connectLedgerReadPorts({});
  assert.deepEqual([ports.finder, ports.cost, ports.amounts], [undefined, undefined, undefined]);
  await ports.close();
  const blanks = connectLedgerReadPorts({ finder: "", cost: undefined });
  assert.deepEqual([blanks.finder, blanks.cost, blanks.amounts], [undefined, undefined, undefined]);
});

test("an unset key leaves only its own port absent", async () => {
  const ports = connectLedgerReadPorts({ amounts: "postgres://amounts_reader:pw@127.0.0.1:1/d" });
  try {
    assert.equal(ports.finder, undefined);
    assert.equal(ports.cost, undefined);
    assert.equal(typeof ports.amounts?.amountsFor, "function");
  } finally { await ports.close(); }
});

test("an invalid string, a non-postgres URL, a missing role or host, or one role used twice refuses the whole call, and the message never contains a connection string", () => {
  const secret = "supersecretpw";
  const refusals: Array<Parameters<typeof connectLedgerReadPorts>[0]> = [
    { finder: "not a url" }, { finder: "mysql://a@h/d" }, { finder: "postgres://h/d" }, { finder: "postgres://:pw@h/d" },
    { finder: `postgres://same:${secret}@h/d`, cost: `postgres://same:${secret}@h/other` },
    { cost: "postgres://a@h/d", amounts: "postgres://b@h/d", finder: "postgres://a@h2/d" },
    // the driver merges query parameters over its options, so none may be used to undo the read-only session or the distinct-role check
    { finder: "postgres://f@127.0.0.1/d?options=-c%20default_transaction_read_only%3Doff" }, { finder: "postgres://f@127.0.0.1/d?user=other" }, { finder: "postgres://f@127.0.0.1/d?host=elsewhere" },
    { finder: "postgres://f@127.0.0.1/d?application_name=x" }, { finder: "postgres://f@127.0.0.1/d?sslmode=require&sslmode=disable" },
    // a remote host needs TLS
    { finder: "postgres://f@db.example/d" }, { finder: "postgres://f@db.example/d?sslmode=disable" }, { finder: "postgres://f@db.example/d?sslmode=prefer" },
  ];
  for (const urls of refusals) {
    assert.throws(() => connectLedgerReadPorts(urls), (error: unknown) => error instanceof Error && !error.message.includes(secret) && !/postgres:\/\//.test(error.message), JSON.stringify(Object.keys(urls)));
  }
});

test("a remote host with sslmode=require and a loopback host without it are accepted", async () => {
  const ports = connectLedgerReadPorts({ finder: "postgres://f@db.example/d?sslmode=require", cost: "postgres://c@127.0.0.1/d", amounts: "postgres://a@localhost/d" });
  try { assert.ok(ports.finder && ports.cost && ports.amounts); } finally { await ports.close(); }
});

test("the port methods validate their ids before any SQL (the adapters reject, the pool is never used)", async () => {
  const ports = connectLedgerReadPorts({ finder: "postgres://f@127.0.0.1:1/d", cost: "postgres://c@127.0.0.1:1/d", amounts: "postgres://a@127.0.0.1:1/d" });
  try {
    await assert.rejects(ports.cost!.costFor("has space"), (error: unknown) => (error as { code?: string }).code === "INVALID_INPUT");
    await assert.rejects(ports.amounts!.amountsFor("not-a-uuid", "op-1"), (error: unknown) => (error as { code?: string }).code === "INVALID_INPUT");
    await assert.rejects(ports.amounts!.amountsFor("00000000-0000-4000-8000-0000000000a1", ""), (error: unknown) => (error as { code?: string }).code === "INVALID_INPUT");
  } finally { await ports.close(); }
});
