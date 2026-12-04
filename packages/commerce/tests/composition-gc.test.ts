/**
 * M3-F3b: the delete-only R2 adapter (against a fake S3 sender, no network), and the static guarantees that keep the collector
 * library-only: no route, no scheduler and no web code reaches it, the request-path storage has no delete, and the one new key is a
 * bare commented name in `.env.example`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { AssetRemovalRefused, compositionAssetRemover, compositionAssetStorage } from "../src/composition-storage";
import { sha256, png } from "./composition-fixtures";

const here = new URL(".", import.meta.url).pathname, repo = join(here, "..", "..", "..");
const env = { M2_ENV: "local", M2_R2_ACCOUNT_ID: "a".repeat(32), M2_R2_BUCKET: "vynvori-staging-test" } as never;
const compositionId = "0b7f4a52-8d1f-4c8e-9e15-0a3f2f5b7c11";
const keyFor = (hash: string, id = compositionId) => `private/composition/v1/${id}/${hash}`;
const bytes = png(10, 10), hash = sha256(bytes);
const original = { Metadata: { sha256: hash, kind: "customer_original" }, ContentLength: bytes.length };

type Reply = (name: string, input: Record<string, unknown>) => unknown;
/** A fake S3 sender: every command goes to `reply`; a thrown value is the SDK error. Records the commands it saw. */
function fakeS3(reply: Reply) {
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: test double sees arbitrary SDK commands
  const sender = { async send(command: any) { const name = command.constructor.name as string; calls.push({ name, input: command.input }); return reply(name, command.input); } };
  return { sender: sender as never, calls };
}
const http = (status: number) => Object.assign(new Error("http " + status), { $metadata: { httpStatusCode: status } });

test("remover: verifies the stored object is the asset's original, then deletes it, and answers 'deleted'", async () => {
  const fake = fakeS3(name => { if (name === "HeadObjectCommand") return original; if (name === "DeleteObjectCommand") return {}; throw new Error("unexpected " + name); });
  assert.equal(await compositionAssetRemover(env, fake.sender).remove(keyFor(hash), hash, bytes.length), "deleted");
  assert.deepEqual(fake.calls.map(c => c.name), ["HeadObjectCommand", "DeleteObjectCommand"]);
  for (const call of fake.calls) assert.deepEqual([call.input.Bucket, call.input.Key], ["vynvori-staging-test", keyFor(hash)]);
});

test("remover: an object that is already gone is 'absent' (HEAD 404 or DELETE 404), and nothing else is called", async () => {
  const headMissing = fakeS3(() => { throw http(404); });
  assert.equal(await compositionAssetRemover(env, headMissing.sender).remove(keyFor(hash), hash, bytes.length), "absent");
  assert.deepEqual(headMissing.calls.map(c => c.name), ["HeadObjectCommand"], "no delete is sent for an absent object");
  const raced = fakeS3(name => { if (name === "HeadObjectCommand") return original; throw http(404); });
  assert.equal(await compositionAssetRemover(env, raced.sender).remove(keyFor(hash), hash, bytes.length), "absent");
});

test("remover: ready() is a HeadBucket on the configured bucket and rejects when the bucket does not answer", async () => {
  const good = fakeS3(() => ({}));
  await compositionAssetRemover(env, good.sender).ready();
  assert.deepEqual(good.calls.map(c => [c.name, c.input.Bucket]), [["HeadBucketCommand", "vynvori-staging-test"]]);
  await assert.rejects(compositionAssetRemover(env, fakeS3(() => { throw http(404); }).sender).ready());
});

test("remover: AccessDenied, server errors and timeouts are errors, never 'absent', and are not retried", async () => {
  for (const failure of [http(403), http(500), http(503), new Error("timeout")]) {
    const onHead = fakeS3(() => { throw failure; });
    await assert.rejects(compositionAssetRemover(env, onHead.sender).remove(keyFor(hash), hash, bytes.length), (e: unknown) => !(e instanceof AssetRemovalRefused));
    assert.equal(onHead.calls.length, 1, "one attempt only");
    const onDelete = fakeS3(name => { if (name === "HeadObjectCommand") return original; throw failure; });
    await assert.rejects(compositionAssetRemover(env, onDelete.sender).remove(keyFor(hash), hash, bytes.length), (e: unknown) => !(e instanceof AssetRemovalRefused));
    assert.equal(onDelete.calls.length, 2);
  }
});

test("remover: hostile or malformed arguments are refused with zero storage calls", async () => {
  const fake = fakeS3(() => original), remover = compositionAssetRemover(env, fake.sender);
  const cases: [string, string, number][] = [
    ["../etc/passwd", hash, bytes.length], ["private/composition/v1/x/" + hash, hash, bytes.length], [`public/composition/v1/${compositionId}/${hash}`, hash, bytes.length],
    [keyFor(hash) + "/../x", hash, bytes.length], [keyFor("f".repeat(64)), hash, bytes.length], [keyFor(hash), "not-a-hash", bytes.length],
    [keyFor(hash), hash, 0], [keyFor(hash), hash, -1], [keyFor(hash), hash, 1.5], [keyFor(hash), hash, Number.NaN], [`private/staging/synthetic/v1/${compositionId}/${hash}.png`, hash, bytes.length],
  ];
  for (const [key, expected, size] of cases) await assert.rejects(remover.remove(key, expected, size), AssetRemovalRefused, key);
  assert.equal(fake.calls.length, 0);
});

test("remover: a stored object that is not the asset's original is refused and never deleted, and the error does not name the key", async () => {
  const wrong: Record<string, unknown>[] = [
    { ...original, Metadata: { ...original.Metadata, sha256: "0".repeat(64) } }, { ...original, Metadata: { sha256: hash } }, { ...original, Metadata: { ...original.Metadata, kind: "derivative" } },
    { ...original, ContentLength: bytes.length + 1 }, { Metadata: original.Metadata }, {},
  ];
  for (const head of wrong) {
    const fake = fakeS3(name => { if (name === "HeadObjectCommand") return head; throw new Error("must not be called: " + name); });
    await assert.rejects(compositionAssetRemover(env, fake.sender).remove(keyFor(hash), hash, bytes.length), (e: unknown) => e instanceof AssetRemovalRefused && !String((e as Error).message).includes(compositionId));
    assert.deepEqual(fake.calls.map(c => c.name), ["HeadObjectCommand"], "no delete was sent");
  }
});

test("the request-path storage has no delete: removal exists only on the separate remover", () => {
  const storage = compositionAssetStorage(env, fakeS3(() => ({})).sender);
  assert.equal("remove" in storage, false); assert.equal("delete" in storage, false); assert.equal("presign" in storage, false);
  assert.deepEqual(Object.keys(compositionAssetRemover(env, fakeS3(() => ({})).sender)).sort(), ["close", "ready", "remove"]);
});

const walk = (dir: string): string[] => readdirSync(dir).flatMap(name => { const path = join(dir, name); return statSync(path).isDirectory() ? (name === "node_modules" || name === ".next" ? [] : walk(path)) : /\.(ts|tsx|mjs)$/.test(name) ? [path] : []; });

test("the collector is library-only: nothing in apps/web, no route and no scheduler references it", () => {
  const names = /collectExpiredGuestObjects|compositionAssetRemover|AssetRemovalRefused|listExpiredGuestAssets|recordObjectRemoval|composition-gc|resolveGuestObjectGcGraceMs|M3_GC_GUEST_OBJECT_GRACE_SECONDS/;
  for (const root of ["apps/web", "apps/medusa", "services", "scripts"]) for (const file of walk(join(repo, root))) assert.doesNotMatch(readFileSync(file, "utf8"), names, file);
  const allowed = new Set(["composition-gc.ts", "composition-storage.ts", "composition-index.ts"]);
  for (const file of walk(join(repo, "packages/commerce/src"))) if (!allowed.has(file.split("/").pop()!)) assert.doesNotMatch(readFileSync(file, "utf8"), names, file);
});

test("the one new key is a bare commented name in .env.example, listed once, with no value", () => {
  const lines = readFileSync(join(repo, ".env.example"), "utf8").split("\n").filter(line => line.includes("M3_GC_GUEST_OBJECT_GRACE_SECONDS"));
  assert.deepEqual(lines.filter(line => /^# M3_GC_GUEST_OBJECT_GRACE_SECONDS=$/.test(line)).length, 1);
  assert.equal(lines.every(line => line.startsWith("#")), true, "never set outside a comment");
});
