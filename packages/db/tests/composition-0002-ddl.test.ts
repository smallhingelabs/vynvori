import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { EMPTY_SYNTHETIC_SCENE, SYNTHETIC_PREVIEW_PROFILE } from "@vynvori/contracts";
import { applyCompositionMigrations, compositionMigrationPlan, CompositionMigrationError } from "../src/composition-migrations";
import { compositionStore } from "../src/composition-store";
import {
  connectionString, freshCompositionDatabase, databaseFor, compositionPool, poolBudget,
  DECLARED_PEAK_CONNECTIONS, M3_CONNECTION_BUDGET,
} from "./composition-fixture";

// CI sets CI_REQUIRE_PG_TESTS=1 so a missing database fails the run instead of silently skipping.
const requirePg = process.env.CI_REQUIRE_PG_TESTS === "1";
const hashOf = (label: string) => createHash("sha256").update(label).digest("hex");

test("M3 connection budget: declared peaks fit the shared 40-connection ceiling", () => {
  const total = Object.values(DECLARED_PEAK_CONNECTIONS).reduce((sum, n) => sum + n, 0);
  assert.ok(total <= M3_CONNECTION_BUDGET, `declared M3 peak ${total} exceeds the ${M3_CONNECTION_BUDGET}-connection budget`);
  assert.deepEqual(poolBudget(10, "concurrency"), { max: 7, degraded: true });
  assert.deepEqual(poolBudget(250, "concurrency"), { max: 18, degraded: false });
  assert.deepEqual(poolBudget(250, "standard"), { max: 3, degraded: false });
});

test("M3 0002 DDL: lifecycle, immutability, rate buckets, locks and rollback in disposable PostgreSQL", { skip: !connectionString && !requirePg }, async t => {
  assert.ok(connectionString, "CI_REQUIRE_PG_TESTS=1 requires M3_TEST_POSTGRES_URL");
  let client: Client = await freshCompositionDatabase("ddl");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const extraClient = () => {
    const url = new URL(connectionString!); url.pathname = "/" + databaseFor("ddl");
    return new Client({ connectionString: url.toString() });
  };
  let windowTick = 0;
  const nextWindow = () => new Date(Date.now() + windowTick++ * 1000);

  async function makeAsset(label: string) {
    const id = randomUUID(); // composition id doubles as the guest_draft id, as in the 0001 fixture pattern.
    const assetId = randomUUID();
    const hash = hashOf(label + ":bytes");
    await q(
      "INSERT INTO vynvori_composition.print_profiles(profile_id,version,status,definition,definition_sha256) VALUES('p','1','synthetic_unapproved','{}',$1) ON CONFLICT DO NOTHING",
      ["a".repeat(64)],
    );
    await q("INSERT INTO vynvori_identity.guest_drafts(id,capability_hash,expires_at) VALUES($1,$2,now()+interval '1 day')", [id, hashOf(label + ":cap")]);
    await q(
      "INSERT INTO vynvori_composition.compositions(id,guest_draft_id,product_family,print_profile_id,print_profile_version,lifecycle_state,draft_scene,draft_scene_sha256) VALUES($1,$1,'f','p','1','guest_draft','{}',$2)",
      [id, hashOf(label + ":scene")],
    );
    await q(
      "INSERT INTO vynvori_composition.assets(id,composition_id,kind,object_key,sha256,mime,byte_size,width_px,height_px) VALUES($1,$2,'customer_original',$3,$4,'image/png',10,1,1)",
      [assetId, id, `private/composition/v1/${id}/${hash}`, hash],
    );
    return { compositionId: id, assetId, hash };
  }

  async function openAttempt(assetId: string, compositionId: string) {
    const attemptId = randomUUID();
    await q(
      "INSERT INTO vynvori_composition.asset_scan_attempts(attempt_id, asset_id, composition_id, lease_expires_at) VALUES ($1,$2,$3, now() + interval '1 minute')",
      [attemptId, assetId, compositionId],
    );
    return attemptId;
  }
  async function cleanFields(assetId: string, compositionId: string) {
    // Only one open attempt per asset is allowed; close any attempt left open by an earlier call for this asset.
    await q("UPDATE vynvori_composition.asset_scan_attempts SET finished_at = now(), outcome = 'completed' WHERE asset_id = $1 AND finished_at IS NULL", [assetId]);
    const attemptId = await openAttempt(assetId, compositionId);
    return { attemptId, scannerId: "synthetic-scanner", engineVersion: "1.0.0", definitionsVersion: "2026-11-04", evidenceRef: "evidence://synthetic/1" };
  }
  type EventFields = { attemptId?: string | null; scannerId?: string | null; engineVersion?: string | null; definitionsVersion?: string | null; evidenceRef?: string | null; reasonCode?: string | null; sha?: string };
  function scanEvent(assetId: string, compositionId: string, hash: string, seq: number, from: string, to: string, opts: EventFields = {}) {
    return q(
      `INSERT INTO vynvori_composition.asset_scan_events
         (asset_id, composition_id, seq, from_status, to_status, asset_sha256, attempt_id, scanner_id, engine_version, definitions_version, evidence_ref, reason_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [assetId, compositionId, seq, from, to, opts.sha ?? hash, opts.attemptId ?? null, opts.scannerId ?? null, opts.engineVersion ?? null, opts.definitionsVersion ?? null, opts.evidenceRef ?? null, opts.reasonCode ?? null],
    );
  }

  try {
    await t.test("0002 is pinned and replay applies nothing; journal drift on 0002 is rejected", async () => {
      const plan = compositionMigrationPlan();
      assert.equal(plan.migrations.length, 6);
      assert.equal(plan.migrations[1]!.file, "0002_asset_access_and_limits.sql");
      const expected = { database: databaseFor("ddl"), role: "synthetic", planSha256: plan.digest };
      assert.equal((await applyCompositionMigrations(client, expected)).applied, 0);
      await q("UPDATE vynvori_composition_migrations.applied SET sha256='0'||substr(sha256,2) WHERE file=$1", ["0002_asset_access_and_limits.sql"]);
      await assert.rejects(applyCompositionMigrations(client, expected), (e: unknown) => e instanceof CompositionMigrationError && e.code === "HISTORY_OR_SCHEMA_DRIFT");
      await q("UPDATE vynvori_composition_migrations.applied SET sha256=$1 WHERE file=$2", [plan.migrations[1]!.sha256, "0002_asset_access_and_limits.sql"]);
    });

    await t.test("0002 SQL is additive-only", () => {
      const sql = readFileSync(new URL("../composition-migrations/0002_asset_access_and_limits.sql", import.meta.url), "utf8");
      const stripped = sql.replace(/--.*$/gm, "");
      assert.doesNotMatch(
        stripped,
        /\b(GRANT|REVOKE|DROP\s+(TABLE|SCHEMA|FUNCTION|INDEX)|TRUNCATE\s+vynvori|ALTER\s+TABLE\s+vynvori_composition\.(compositions|assets|composition_versions|print_profiles))\b/i,
        "additive only: no grants, drops, truncates or alterations of an existing table",
      );
      const createIndexOnCompositions = stripped.match(/CREATE\s+INDEX[^;]*ON\s+vynvori_composition\.compositions\b/gi) ?? [];
      assert.equal(createIndexOnCompositions.length, 1, "exactly one new index is the only change to the existing compositions table");
    });

    await t.test("scan lifecycle: implicit pending and every legal edge is accepted", async () => {
      {
        const { compositionId, assetId, hash } = await makeAsset("legal-pending-clean");
        await scanEvent(assetId, compositionId, hash, 1, "pending", "clean", await cleanFields(assetId, compositionId));
      }
      {
        const { compositionId, assetId, hash } = await makeAsset("legal-pending-quarantined");
        await scanEvent(assetId, compositionId, hash, 1, "pending", "quarantined", await cleanFields(assetId, compositionId));
      }
      {
        const { compositionId, assetId, hash } = await makeAsset("legal-pending-unknown");
        await scanEvent(assetId, compositionId, hash, 1, "pending", "unknown", { reasonCode: "scanner_timeout" });
      }
      {
        const { compositionId, assetId, hash } = await makeAsset("legal-unknown-pending");
        await scanEvent(assetId, compositionId, hash, 1, "pending", "unknown", { reasonCode: "scanner_timeout" });
        await scanEvent(assetId, compositionId, hash, 2, "unknown", "pending", { reasonCode: "rescan_requested" });
      }
      {
        const { compositionId, assetId, hash } = await makeAsset("legal-clean-quarantined");
        await scanEvent(assetId, compositionId, hash, 1, "pending", "clean", await cleanFields(assetId, compositionId));
        await scanEvent(assetId, compositionId, hash, 2, "clean", "quarantined", await cleanFields(assetId, compositionId));
      }
    });

    await t.test("scan lifecycle: every illegal edge is rejected", async () => {
      {
        const { compositionId, assetId, hash } = await makeAsset("illegal-pending-pending");
        await assert.rejects(scanEvent(assetId, compositionId, hash, 1, "pending", "pending", { reasonCode: "x" }), /not allowed/);
      }
      {
        const { compositionId, assetId, hash } = await makeAsset("illegal-clean-pending");
        await scanEvent(assetId, compositionId, hash, 1, "pending", "clean", await cleanFields(assetId, compositionId));
        await assert.rejects(scanEvent(assetId, compositionId, hash, 2, "clean", "pending", { reasonCode: "x" }), /not allowed/);
      }
      {
        const { compositionId, assetId, hash } = await makeAsset("illegal-quarantined-terminal");
        await scanEvent(assetId, compositionId, hash, 1, "pending", "quarantined", await cleanFields(assetId, compositionId));
        for (const to of ["pending", "clean", "unknown"] as const) {
          await assert.rejects(scanEvent(assetId, compositionId, hash, 2, "quarantined", to, { reasonCode: "x", ...(await cleanFields(assetId, compositionId)) }), /not allowed/);
        }
      }
      {
        const { compositionId, assetId, hash } = await makeAsset("illegal-from-mismatch");
        await scanEvent(assetId, compositionId, hash, 1, "pending", "clean", await cleanFields(assetId, compositionId));
        await assert.rejects(scanEvent(assetId, compositionId, hash, 2, "pending", "unknown", { reasonCode: "x" }), /does not match the current status/);
      }
    });

    await t.test("scan lifecycle: asset_sha256 mismatch is rejected", async () => {
      const { compositionId, assetId } = await makeAsset("hash-mismatch");
      await assert.rejects(scanEvent(assetId, compositionId, "f".repeat(64), 1, "pending", "clean", await cleanFields(assetId, compositionId)), /does not match the asset row/);
    });

    await t.test("scan lifecycle: seq must be gap-free; duplicates rejected", async () => {
      const { compositionId, assetId, hash } = await makeAsset("seq-gap");
      await assert.rejects(scanEvent(assetId, compositionId, hash, 2, "pending", "clean", await cleanFields(assetId, compositionId)), /gap-free/);
      await scanEvent(assetId, compositionId, hash, 1, "pending", "clean", await cleanFields(assetId, compositionId));
      await assert.rejects(scanEvent(assetId, compositionId, hash, 1, "clean", "quarantined", await cleanFields(assetId, compositionId)), /gap-free/);
    });

    await t.test("scan lifecycle: clean/quarantined require scanner, engine, definitions, evidence and attempt; unknown/pending(rescan) require reason_code", async () => {
      const { compositionId, assetId, hash } = await makeAsset("required-fields");
      await assert.rejects(scanEvent(assetId, compositionId, hash, 1, "pending", "clean", {}), /check/i);
      const attemptId = await openAttempt(assetId, compositionId);
      await assert.rejects(scanEvent(assetId, compositionId, hash, 1, "pending", "clean", { attemptId, scannerId: "s" }), /check/i);
      await assert.rejects(scanEvent(assetId, compositionId, hash, 1, "pending", "unknown", {}), /check/i);

      const { compositionId: c2, assetId: a2, hash: h2 } = await makeAsset("required-fields-pending-rescan");
      await scanEvent(a2, c2, h2, 1, "pending", "unknown", { reasonCode: "x" });
      await assert.rejects(scanEvent(a2, c2, h2, 2, "unknown", "pending", {}), /check/i);
    });

    await t.test("scan events are immutable: UPDATE, DELETE and TRUNCATE are all rejected", async () => {
      const { compositionId, assetId, hash } = await makeAsset("immutable-events");
      await scanEvent(assetId, compositionId, hash, 1, "pending", "unknown", { reasonCode: "x" });
      await assert.rejects(q("UPDATE vynvori_composition.asset_scan_events SET reason_code='y' WHERE asset_id=$1", [assetId]), /immutable/);
      await assert.rejects(q("DELETE FROM vynvori_composition.asset_scan_events WHERE asset_id=$1", [assetId]), /immutable/);
      await assert.rejects(q("TRUNCATE vynvori_composition.asset_scan_events"), /immutable|cannot truncate/);
    });

    await t.test("scan attempts: one open attempt per asset; update is a one-way close only", async () => {
      const { compositionId, assetId } = await makeAsset("attempts");
      const attemptId = await openAttempt(assetId, compositionId);
      await assert.rejects(openAttempt(assetId, compositionId), /duplicate key|unique/i);
      await q("UPDATE vynvori_composition.asset_scan_attempts SET finished_at = now(), outcome = 'completed' WHERE attempt_id = $1", [attemptId]);
      await assert.rejects(q("UPDATE vynvori_composition.asset_scan_attempts SET finished_at = now(), outcome = 'completed' WHERE attempt_id = $1", [attemptId]), /one-way|already closed/);
      const attemptId2 = await openAttempt(assetId, compositionId);
      await assert.rejects(q("UPDATE vynvori_composition.asset_scan_attempts SET started_at = now() WHERE attempt_id = $1", [attemptId2]), /only finished_at\/outcome may change/);
      await assert.rejects(q("DELETE FROM vynvori_composition.asset_scan_attempts WHERE attempt_id = $1", [attemptId2]), /immutable/);
      await assert.rejects(q("TRUNCATE vynvori_composition.asset_scan_attempts"), /immutable|cannot truncate/);
    });

    await t.test("download grants: token uniqueness, expiry CHECK, and only redeemed_at NULL->non-null may change", async () => {
      const { compositionId, assetId } = await makeAsset("grants");
      const grantId = randomUUID(), token = hashOf("grants:token");
      await assert.rejects(
        q(
          "INSERT INTO vynvori_composition.asset_download_grants(grant_id, token_hash, asset_id, composition_id, principal_kind, principal_hash, issued_at, expires_at) VALUES ($1,$2,$3,$4,'guest',$5, now(), now())",
          [grantId, token, assetId, compositionId, hashOf("grants:principal")],
        ),
        /check/i,
      );
      await q(
        "INSERT INTO vynvori_composition.asset_download_grants(grant_id, token_hash, asset_id, composition_id, principal_kind, principal_hash, expires_at) VALUES ($1,$2,$3,$4,'guest',$5, now() + interval '1 hour')",
        [grantId, token, assetId, compositionId, hashOf("grants:principal")],
      );
      await assert.rejects(
        q(
          "INSERT INTO vynvori_composition.asset_download_grants(grant_id, token_hash, asset_id, composition_id, principal_kind, principal_hash, expires_at) VALUES ($1,$2,$3,$4,'guest',$5, now() + interval '1 hour')",
          [randomUUID(), token, assetId, compositionId, hashOf("grants:principal")],
        ),
        /duplicate key|unique/i,
      );
      await q("UPDATE vynvori_composition.asset_download_grants SET redeemed_at = now() WHERE grant_id = $1", [grantId]);
      await assert.rejects(q("UPDATE vynvori_composition.asset_download_grants SET redeemed_at = now() WHERE grant_id = $1", [grantId]), /one-way|already redeemed/);
      await assert.rejects(q("UPDATE vynvori_composition.asset_download_grants SET principal_kind = 'owner' WHERE grant_id = $1", [grantId]), /only redeemed_at may change/);
      await assert.rejects(q("DELETE FROM vynvori_composition.asset_download_grants WHERE grant_id = $1", [grantId]), /immutable/);
      await assert.rejects(q("TRUNCATE vynvori_composition.asset_download_grants"), /immutable|cannot truncate/);
    });

    await t.test("rate-limit buckets: bucket_key pattern accepts the ten operations with the right subjects, rejects others; count < 1 rejected", async () => {
      const subjectUuid = randomUUID();
      const ok = [
        "GUEST_CREATE_GLOBAL:global", "ASSET_UPLOAD_GLOBAL:global",
        `GUEST_WRITE:${subjectUuid}`, `GUEST_ASSET_UPLOAD:${subjectUuid}`, `GUEST_DOWNLOAD_GRANT:${subjectUuid}`, `GUEST_RESCAN:${subjectUuid}`,
        `OWNER_WRITE:${subjectUuid}`, `OWNER_ASSET_UPLOAD:${subjectUuid}`, `OWNER_DOWNLOAD_GRANT:${subjectUuid}`, `OWNER_RESCAN:${subjectUuid}`,
      ];
      assert.equal(ok.length, 10);
      for (const key of ok) await q("INSERT INTO vynvori_composition.rate_limit_buckets(bucket_key, window_start, count) VALUES ($1, $2, 1)", [key, nextWindow()]);
      const bad = ["GUEST_CREATE_GLOBAL:" + subjectUuid, "GUEST_WRITE:global", "UNKNOWN_OP:global", `guest_write:${subjectUuid}`];
      for (const key of bad) await assert.rejects(q("INSERT INTO vynvori_composition.rate_limit_buckets(bucket_key, window_start, count) VALUES ($1, $2, 1)", [key, nextWindow()]), /check/i);
      await assert.rejects(q("INSERT INTO vynvori_composition.rate_limit_buckets(bucket_key, window_start, count) VALUES ($1, $2, 0)", ["GUEST_CREATE_GLOBAL:global", nextWindow()]), /check/i);
    });

    await t.test("lock helpers: m3_lock_key_from_hash keeps the class-4 high word for negative and extreme inputs", async () => {
      for (const h of [-1, -2147483648, 2147483647, 0, 1, -42]) {
        const { rows } = await q("SELECT vynvori_composition.m3_lock_key_from_hash($1) AS k", [h]);
        const key = BigInt(rows[0].k as string);
        assert.equal(key >> 32n, 4n, `h=${h} should keep the class-4 high word, got key=${key}`);
      }
    });

    await t.test("lock helpers: m3_lock_asset takes the composition lock before the asset lock", async () => {
      const { compositionId, assetId } = await makeAsset("lock-order");
      const blocker = extraClient(), waiter = extraClient(), probe = extraClient();
      await blocker.connect(); await waiter.connect(); await probe.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT pg_advisory_xact_lock(vynvori_composition.m3_lock_key_from_hash(hashtext($1::text)))", [assetId]);

        await waiter.query("BEGIN");
        const waiterPid = (await waiter.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const blocked = waiter.query("SELECT vynvori_composition.m3_lock_asset($1,$2)", [compositionId, assetId]);

        await new Promise(resolve => setTimeout(resolve, 300));
        const locks = await probe.query("SELECT granted FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' ORDER BY granted DESC", [waiterPid]);
        assert.equal(locks.rows.length, 2, "the waiter should hold exactly two advisory locks while blocked: composition (granted) and asset (waiting)");
        assert.equal(locks.rows[0].granted, true, "the composition lock must already be granted");
        assert.equal(locks.rows[1].granted, false, "the asset lock is still waiting on the blocker");

        await blocker.query("ROLLBACK");
        await blocked;
        await waiter.query("ROLLBACK");
      } finally {
        await blocker.end().catch(() => {}); await waiter.end().catch(() => {}); await probe.end().catch(() => {});
      }
    });

    await t.test("fixture pool sizing matches SHOW max_connections and the declared caps", async () => {
      const { pool, max, degraded, serverMax } = await compositionPool("ddl", "standard");
      try { assert.equal(degraded, false); assert.equal(max, 3); assert.ok(serverMax >= 50); } finally { await pool.end(); }
    });

    // ---- 0003 storefront tag (ADR-0025). Information only: no test below makes an access decision depend on the tag. ----
    const SF_RE = /^[a-z][a-z0-9-]{1,30}$/;
    async function profileRow() {
      await q("INSERT INTO vynvori_composition.print_profiles(profile_id,version,status,definition,definition_sha256) VALUES('p','1','synthetic_unapproved','{}',$1) ON CONFLICT DO NOTHING", ["a".repeat(64)]);
    }
    /** A guest composition carrying `tag` (null = untagged); the composition id doubles as the guest draft id, as in makeAsset. */
    async function compositionWith(label: string, tag: string | null) {
      const id = randomUUID();
      await profileRow();
      await q("INSERT INTO vynvori_identity.guest_drafts(id,capability_hash,expires_at) VALUES($1,$2,now()+interval '1 day')", [id, hashOf(label + ":cap")]);
      await q(
        "INSERT INTO vynvori_composition.compositions(id,guest_draft_id,product_family,print_profile_id,print_profile_version,lifecycle_state,draft_scene,draft_scene_sha256,storefront_id) VALUES($1,$1,'f','p','1','guest_draft','{}',$2,$3)",
        [id, hashOf(label + ":scene"), tag],
      );
      return id;
    }
    const assetWith = (compositionId: string, label: string, tag: string | null) => {
      const hash = hashOf(label + ":bytes");
      return q(
        "INSERT INTO vynvori_composition.assets(id,composition_id,kind,object_key,sha256,mime,byte_size,width_px,height_px,storefront_id) VALUES($1,$2,'customer_original',$3,$4,'image/png',10,1,1,$5)",
        [randomUUID(), compositionId, `private/composition/v1/${compositionId}/${hash}`, hash, tag],
      );
    };

    await t.test("0003 is pinned third, its SQL is additive-only, and existing rows are neither backfilled nor given a default", async () => {
      const plan = compositionMigrationPlan();
      assert.equal(plan.migrations.length, 6);
      assert.equal(plan.migrations[2]!.file, "0003_storefront_tag.sql");
      const stripped = readFileSync(new URL("../composition-migrations/0003_storefront_tag.sql", import.meta.url), "utf8").replace(/--.*$/gm, "");
      assert.doesNotMatch(stripped, /\b(GRANT|REVOKE|DROP|TRUNCATE|DELETE\s+FROM|INSERT\s+INTO|DEFAULT|NOT\s+NULL)\b/i, "additive only: no grants, drops, truncates, writes, defaults or NOT NULL");
      assert.doesNotMatch(stripped, /\bUPDATE\s+vynvori/i, "no backfill");
      const alters = stripped.match(/ALTER\s+TABLE[^;]*;/gi) ?? [];
      assert.equal(alters.length, 2);
      for (const statement of alters) assert.match(statement, /^ALTER\s+TABLE\s+vynvori_composition\.(compositions|assets)\s+ADD\s+COLUMN\s+storefront_id\s+text\s+NULL\s+CONSTRAINT\s+\w+\s+CHECK\s*\(/i);
      const columns = (await q("SELECT table_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema='vynvori_composition' AND column_name='storefront_id' ORDER BY table_name")).rows;
      assert.deepEqual(columns, [
        { table_name: "assets", data_type: "text", is_nullable: "YES", column_default: null },
        { table_name: "compositions", data_type: "text", is_nullable: "YES", column_default: null },
      ]);
      // Every row written by the tests above supplied no tag: it is untagged (NULL), never guessed.
      assert.equal((await q("SELECT (SELECT count(*) FROM vynvori_composition.compositions WHERE storefront_id IS NOT NULL) + (SELECT count(*) FROM vynvori_composition.assets WHERE storefront_id IS NOT NULL) AS n")).rows[0].n, "0");
      assert.ok((await q("SELECT count(*)::int AS n FROM vynvori_composition.compositions")).rows[0].n > 0, "the pre-existing rows are still there");
    });

    await t.test("0003 shape CHECK: brand-id shapes are accepted, anything else is rejected, on both tables; NULL is the untagged value", async () => {
      for (const good of ["vynvori", "memeskins", "ab", "a-b-9", "x" + "y".repeat(30)]) {
        assert.match(good, SF_RE);
        const id = await compositionWith("shape-good-" + good, good);
        await assetWith(id, "shape-good-" + good, good);
      }
      await compositionWith("shape-null", null);
      for (const bad of ["", "a", "A", "MemeSkins", "1abc", "-abc", "meme skins", "memeskins.com", "meme_skins", "x" + "y".repeat(31), "méme"]) {
        assert.doesNotMatch(bad, SF_RE);
        await assert.rejects(compositionWith("shape-bad-" + bad.length + bad, bad), /compositions_storefront_id_format|check/i, `composition rejects ${JSON.stringify(bad)}`);
      }
      // The match trigger fires before the CHECK and a composition can only carry a valid tag, so an invalid asset tag is refused by the trigger first.
      const parent = await compositionWith("shape-asset-parent", "vynvori");
      await assert.rejects(assetWith(parent, "shape-asset-bad", "Not A Brand"), /must equal the storefront_id/);
      // The assets CHECK is the second line of defence; reach it by disabling the trigger for one statement (the test role owns the table).
      await q("ALTER TABLE vynvori_composition.assets DISABLE TRIGGER assets_storefront_matches");
      try { await assert.rejects(assetWith(parent, "shape-asset-bad-2", "Not A Brand"), /assets_storefront_id_format/); }
      finally { await q("ALTER TABLE vynvori_composition.assets ENABLE TRIGGER assets_storefront_matches"); }
      await assert.rejects(assetWith(parent, "shape-asset-bad-3", "memeskins"), /must equal the storefront_id/, "the trigger is enforced again");
    });

    await t.test("0003 a composition's tag is set at creation and never changes or clears; other updates are unaffected", async () => {
      const tagged = await compositionWith("immutable-tagged", "memeskins"), untagged = await compositionWith("immutable-untagged", null);
      for (const next of ["vynvori", null]) await assert.rejects(q("UPDATE vynvori_composition.compositions SET storefront_id=$2 WHERE id=$1", [tagged, next]), /never changes/);
      await assert.rejects(q("UPDATE vynvori_composition.compositions SET storefront_id='vynvori' WHERE id=$1", [untagged]), /never changes/, "an untagged row is not silently tagged later");
      await q("UPDATE vynvori_composition.compositions SET storefront_id='memeskins' WHERE id=$1", [tagged]); // same value: a no-op is allowed
      await q("UPDATE vynvori_composition.compositions SET draft_revision = draft_revision + 1, updated_at = now() WHERE id = ANY($1::uuid[])", [[tagged, untagged]]);
      assert.deepEqual((await q("SELECT storefront_id FROM vynvori_composition.compositions WHERE id=$1", [tagged])).rows[0], { storefront_id: "memeskins" });
    });

    await t.test("0003 an asset carries exactly its composition's tag: equal passes; different, missing or invented is rejected", async () => {
      const tagged = await compositionWith("asset-match-tagged", "memeskins"), untagged = await compositionWith("asset-match-untagged", null);
      await assetWith(tagged, "asset-match-ok-1", "memeskins");
      await assetWith(untagged, "asset-match-ok-2", null);
      await assert.rejects(assetWith(tagged, "asset-match-bad-1", "vynvori"), /must equal the storefront_id/);
      await assert.rejects(assetWith(tagged, "asset-match-bad-2", null), /must equal the storefront_id/);
      await assert.rejects(assetWith(untagged, "asset-match-bad-3", "memeskins"), /must equal the storefront_id/);
      await assert.rejects(q("UPDATE vynvori_composition.assets SET storefront_id='vynvori'"), /immutable/, "assets stay immutable, tag included");
    });

    await t.test("0003 store: createOwned and createGuest tag the composition, insertAsset copies the tag from it, ownership never reads it, invalid ids throw before any write", async () => {
      const { pool } = await compositionPool("ddl", "standard");
      try {
        const store = compositionStore(pool), profile = SYNTHETIC_PREVIEW_PROFILE;
        await store.ensurePrintProfile(profile, createHash("sha256").update(JSON.stringify(profile)).digest("hex"));
        const scene = EMPTY_SYNTHETIC_SCENE(), now = new Date(), quota = { maxAssets: 5, maxBytes: 1_000_000 };
        const user = randomUUID(), other = randomUUID();
        for (const id of [user, other]) await q("INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES($1,'https://issuer.test',$2)", [id, id]);
        const asset = (label: string) => ({ id: randomUUID(), sha256: hashOf("store-tag:" + label), mime: "image/png" as const, byteSize: 10, widthPx: 1, heightPx: 1, objectKey: `private/composition/v1/${randomUUID()}/${hashOf("store-tag:" + label)}` });

        const owned = await store.createOwned({ id: randomUUID(), ownerUserId: user, scene, sceneSha256: hashOf("store-tag:owned"), state: "saved_owned", storefrontId: "memeskins" });
        assert.equal(owned.storefrontId, "memeskins");
        const access = { kind: "owner" as const, userId: user };
        assert.equal((await store.get(owned.id, access, now))!.storefrontId, "memeskins");
        assert.deepEqual((await store.listOwned(user)).map(r => r.storefrontId), ["memeskins"]);

        const inserted = await store.insertAsset(owned.id, access, now, asset("a1"), quota);
        assert.equal(inserted.status, "inserted"); if (inserted.status === "inserted") assert.equal(inserted.asset.storefrontId, "memeskins");
        assert.equal((await q("SELECT storefront_id FROM vynvori_composition.assets WHERE composition_id=$1", [owned.id])).rows[0].storefront_id, "memeskins");
        const listed = await store.listAssets(owned.id, access, now);
        assert.deepEqual(listed!.map(a => a.storefrontId), ["memeskins"]);

        // Omitted and explicit null both store an untagged row; its assets are untagged too.
        for (const input of [{}, { storefrontId: null }]) {
          const untagged = await store.createOwned({ id: randomUUID(), ownerUserId: user, scene, sceneSha256: hashOf("store-tag:untagged"), state: "saved_owned", ...input });
          assert.equal(untagged.storefrontId, null);
          const out = await store.insertAsset(untagged.id, access, now, asset("u" + JSON.stringify(input)), quota);
          assert.equal(out.status === "inserted" ? out.asset.storefrontId : "not inserted", null);
        }

        const capabilityHash = hashOf("store-tag:guest:cap"), gid = randomUUID(), guestAccess = { kind: "guest" as const, capabilityHash };
        const guest = await store.createGuest({ id: gid, capabilityHash, guestExpiresAt: new Date(now.getTime() + 3_600_000), scene, sceneSha256: hashOf("store-tag:guest"), state: "guest_draft", now, liveGuestDraftsMax: 1000, storefrontId: "vynvori" });
        assert.ok(guest.status === "created" && guest.record.storefrontId === "vynvori");
        const guestAsset = await store.insertAsset(gid, guestAccess, now, asset("g1"), quota);
        assert.ok(guestAsset.status === "inserted" && guestAsset.asset.storefrontId === "vynvori");

        // The tag is not an access boundary: another owner sees nothing, whatever tag either row carries, and the same-tag stranger gains nothing.
        const strangerOwned = await store.createOwned({ id: randomUUID(), ownerUserId: other, scene, sceneSha256: hashOf("store-tag:stranger"), state: "saved_owned", storefrontId: "memeskins" });
        assert.equal(await store.get(owned.id, { kind: "owner", userId: other }, now), null);
        assert.equal(await store.get(strangerOwned.id, access, now), null);
        assert.deepEqual(await store.insertAsset(owned.id, { kind: "owner", userId: other }, now, asset("x1"), quota), { status: "not_found" });

        // Tag survives save and claim-adoption (neither writes the column).
        const saved = await store.saveDraft(owned.id, access, now, { expectedRevision: owned.draftRevision, scene, sceneSha256: hashOf("store-tag:saved"), state: "saved_owned" });
        assert.ok(saved.status === "saved" && saved.record.storefrontId === "memeskins");
        await q("UPDATE vynvori_identity.guest_drafts SET owner_id=$2, claimed_at=now() WHERE id=$1", [gid, other]);
        const adopted = await store.adoptClaimedGuest(gid, other, capabilityHash, now);
        assert.equal(adopted!.storefrontId, "vynvori", "a user claiming a draft keeps the brand tag it was created under");

        // Invalid ids throw RangeError and write nothing, on every creating path.
        const before = (await q("SELECT count(*)::int AS n FROM vynvori_composition.compositions")).rows[0].n;
        for (const bad of ["", "A", "x", "memeskins.com", "meme skins", "x" + "y".repeat(31), 7, {}, ["memeskins"]]) {
          await assert.rejects(store.createOwned({ id: randomUUID(), ownerUserId: user, scene, sceneSha256: hashOf("store-tag:bad"), state: "saved_owned", storefrontId: bad as never }), RangeError, `createOwned ${JSON.stringify(bad)}`);
          await assert.rejects(store.createGuest({ id: randomUUID(), capabilityHash: hashOf("store-tag:bad:cap"), guestExpiresAt: new Date(now.getTime() + 3_600_000), scene, sceneSha256: hashOf("store-tag:bad"), state: "guest_draft", now, liveGuestDraftsMax: 1000, storefrontId: bad as never }), RangeError, `createGuest ${JSON.stringify(bad)}`);
        }
        assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_composition.compositions")).rows[0].n, before, "nothing was written");
      } finally { await pool.end(); }
    });

    // The rollback drill needs a pristine database: every table above is append-only or delete-rejecting, so the
    // rows created by the tests already run can never be removed, and a clean-rollback assertion would otherwise
    // always find data present.
    await client.end().catch(() => {});
    client = await freshCompositionDatabase("ddl");

    await t.test("rollback: 0002 up -> down -> up works; 0002 down refuses with data in each guarded table", async () => {
      const down0002 = readFileSync(new URL("../composition-migrations/rollback/0002_asset_access_and_limits.down.sql", import.meta.url), "utf8");
      const down0003 = readFileSync(new URL("../composition-migrations/rollback/0003_storefront_tag.down.sql", import.meta.url), "utf8");
      const down0004 = readFileSync(new URL("../composition-migrations/rollback/0004_guest_object_removals.down.sql", import.meta.url), "utf8");
      const down0005 = readFileSync(new URL("../composition-migrations/rollback/0005_quarantine_release.down.sql", import.meta.url), "utf8");
      const down0006 = readFileSync(new URL("../composition-migrations/rollback/0006_print_profile_approval_refs.down.sql", import.meta.url), "utf8");
      const plan = compositionMigrationPlan();
      const expected = { database: databaseFor("ddl"), role: "synthetic", planSha256: plan.digest };

      assert.equal((await q("SELECT to_regclass('vynvori_composition.asset_scan_events') AS r")).rows[0].r, "vynvori_composition.asset_scan_events");
      await assert.rejects(q(down0002), /a later migration is still applied/, "0002 cannot be rolled back while 0003 is applied");
      await assert.rejects(q(down0003), /a later migration is still applied/, "0003 cannot be rolled back while 0004 is applied");
      await q(down0006);
      await q(down0005);
      await q(down0004);
      await q(down0003);
      await q(down0002);
      assert.equal((await q("SELECT to_regclass('vynvori_composition.asset_scan_events') AS r")).rows[0].r, null);
      assert.equal((await q("SELECT 1 FROM vynvori_composition_migrations.applied WHERE file=$1", ["0002_asset_access_and_limits.sql"])).rows.length, 0);
      assert.equal((await applyCompositionMigrations(client, expected)).applied, 5, "0002, 0003, 0004, 0005 and 0006 re-apply");
      assert.equal((await q("SELECT to_regclass('vynvori_composition.asset_scan_events') AS r")).rows[0].r, "vynvori_composition.asset_scan_events");

      for (const seed of ["events", "attempts", "grants"] as const) {
        await client.end().catch(() => {});
        client = await freshCompositionDatabase("ddl");
        const { compositionId, assetId, hash } = await makeAsset("rollback-guard-" + seed);
        if (seed === "events") await scanEvent(assetId, compositionId, hash, 1, "pending", "unknown", { reasonCode: "x" });
        else if (seed === "attempts") await openAttempt(assetId, compositionId);
        else {
          await q(
            "INSERT INTO vynvori_composition.asset_download_grants(grant_id, token_hash, asset_id, composition_id, principal_kind, principal_hash, expires_at) VALUES ($1,$2,$3,$4,'guest',$5, now() + interval '1 hour')",
            [randomUUID(), hashOf(seed + ":token"), assetId, compositionId, hashOf(seed + ":principal")],
          );
        }
        await q(down0006);
        await q(down0005);
        await q(down0004);
        await q(down0003); // out-of-order rollback is refused by its own guard; this loop proves the data guard
        await assert.rejects(q(down0002), /refusing rollback: scan events, scan attempts or download grants exist/);
      }
    });

    await t.test("rollback: 0001 down refuses while 0002 is applied; the full chain up -> 0002 down -> 0001 down -> up proves the F8 repair", async () => {
      await client.end().catch(() => {});
      client = await freshCompositionDatabase("ddl");
      const down0001 = readFileSync(new URL("../composition-migrations/rollback/0001_composition_scene.down.sql", import.meta.url), "utf8");
      const down0002 = readFileSync(new URL("../composition-migrations/rollback/0002_asset_access_and_limits.down.sql", import.meta.url), "utf8");
      const down0003 = readFileSync(new URL("../composition-migrations/rollback/0003_storefront_tag.down.sql", import.meta.url), "utf8");
      const down0004 = readFileSync(new URL("../composition-migrations/rollback/0004_guest_object_removals.down.sql", import.meta.url), "utf8");
      const down0005 = readFileSync(new URL("../composition-migrations/rollback/0005_quarantine_release.down.sql", import.meta.url), "utf8");
      const down0006 = readFileSync(new URL("../composition-migrations/rollback/0006_print_profile_approval_refs.down.sql", import.meta.url), "utf8");
      const plan = compositionMigrationPlan();
      const expected = { database: databaseFor("ddl"), role: "synthetic", planSha256: plan.digest };

      await assert.rejects(q(down0001), /a later migration is still applied/);

      await q(down0006);

      await q(down0005);
      await q(down0004);
      await q(down0003);
      await q(down0002);
      await q(down0001);
      assert.equal((await q("SELECT to_regnamespace('vynvori_composition') AS ns")).rows[0].ns, null);
      assert.equal((await q("SELECT to_regnamespace('vynvori_composition_migrations') AS ns")).rows[0].ns, null);
      assert.equal((await applyCompositionMigrations(client, expected)).applied, 6);
      assert.equal((await q("SELECT to_regclass('vynvori_composition.asset_scan_events') AS r")).rows[0].r, "vynvori_composition.asset_scan_events");
    });

    await t.test("F8 regression: the OLD (unrepaired) 0001 down script breaks re-apply; the repaired script does not", async () => {
      await client.end().catch(() => {});
      client = await freshCompositionDatabase("ddl");
      const down0002 = readFileSync(new URL("../composition-migrations/rollback/0002_asset_access_and_limits.down.sql", import.meta.url), "utf8");
      const down0003 = readFileSync(new URL("../composition-migrations/rollback/0003_storefront_tag.down.sql", import.meta.url), "utf8");
      const down0004 = readFileSync(new URL("../composition-migrations/rollback/0004_guest_object_removals.down.sql", import.meta.url), "utf8");
      const down0005 = readFileSync(new URL("../composition-migrations/rollback/0005_quarantine_release.down.sql", import.meta.url), "utf8");
      const down0006 = readFileSync(new URL("../composition-migrations/rollback/0006_print_profile_approval_refs.down.sql", import.meta.url), "utf8");
      const plan = compositionMigrationPlan();
      const expected = { database: databaseFor("ddl"), role: "synthetic", planSha256: plan.digest };
      await q(down0006);
      await q(down0005);
      await q(down0004);
      await q(down0003);
      await q(down0002); // leaves only 0001 applied

      const oldBuggyDown = `
        DO $guard$
        BEGIN
          IF to_regclass('vynvori_composition.compositions') IS NULL THEN RAISE EXCEPTION 'schema not present'; END IF;
          IF EXISTS (SELECT 1 FROM vynvori_composition.compositions) OR EXISTS (SELECT 1 FROM vynvori_composition.assets)
             OR EXISTS (SELECT 1 FROM vynvori_composition.composition_versions) THEN
            RAISE EXCEPTION 'refusing rollback: customer composition data exists; export it and delete rows deliberately first';
          END IF;
        END
        $guard$;
        DROP SCHEMA vynvori_composition CASCADE;
        DELETE FROM vynvori_composition_migrations.applied WHERE file = '0001_composition_scene.sql';
      `;
      await q(oldBuggyDown);
      // Reproduces F8: the journal schema survives (now empty) while the data schema is gone, so the runner's
      // hasJournal !== hasSchema check reads this as drift and blocks every future apply.
      await assert.rejects(applyCompositionMigrations(client, expected), (e: unknown) => e instanceof CompositionMigrationError && e.code === "HISTORY_OR_SCHEMA_DRIFT");

      await client.end().catch(() => {});
      client = await freshCompositionDatabase("ddl");
      const down0001 = readFileSync(new URL("../composition-migrations/rollback/0001_composition_scene.down.sql", import.meta.url), "utf8");
      await q(down0006);
      await q(down0005);
      await q(down0004);
      await q(down0003);
      await q(down0002);
      await q(down0001); // the repaired script also drops the now-empty journal schema
      assert.equal((await applyCompositionMigrations(client, expected)).applied, 6);
    });

    await t.test("rollback: 0003 is non-destructive (untagged data survives), refuses while tags exist unless exported, is session-scoped, and stays re-appliable", async () => {
      await client.end().catch(() => {});
      client = await freshCompositionDatabase("ddl");
      const down0003 = readFileSync(new URL("../composition-migrations/rollback/0003_storefront_tag.down.sql", import.meta.url), "utf8");
      const down0004 = readFileSync(new URL("../composition-migrations/rollback/0004_guest_object_removals.down.sql", import.meta.url), "utf8");
      const down0005 = readFileSync(new URL("../composition-migrations/rollback/0005_quarantine_release.down.sql", import.meta.url), "utf8");
      const down0006 = readFileSync(new URL("../composition-migrations/rollback/0006_print_profile_approval_refs.down.sql", import.meta.url), "utf8");
      const plan = compositionMigrationPlan();
      const expected = { database: databaseFor("ddl"), role: "synthetic", planSha256: plan.digest };
      const count = async (table: string) => Number((await q(`SELECT count(*) AS n FROM vynvori_composition.${table}`)).rows[0].n);
      const hasColumn = async () => Number((await q("SELECT count(*) AS n FROM information_schema.columns WHERE table_schema='vynvori_composition' AND column_name='storefront_id'")).rows[0].n);
      const triggers = async () => (await q("SELECT tgname FROM pg_trigger WHERE tgname IN ('compositions_storefront_unchanged','assets_storefront_matches') ORDER BY tgname")).rows.map(r => r.tgname);

      // 1. Untagged data (as every row is before any writer supplies a tag): the rollback needs no confirmation and keeps every row.
      const plain = await makeAsset("rollback-0003-plain");
      assert.equal(await hasColumn(), 2);
      await assert.rejects(q(down0003), /a later migration is still applied/, "0003 cannot be rolled back while 0004 is applied");
      await q(down0006);
      await q(down0005);
      await q(down0004);
      await q(down0003);
      assert.equal(await hasColumn(), 0);
      assert.deepEqual(await triggers(), []);
      assert.equal((await q("SELECT to_regprocedure('vynvori_composition.check_asset_storefront_matches()') AS a, to_regprocedure('vynvori_composition.check_composition_storefront_unchanged()') AS b")).rows[0].a, null);
      assert.equal(await count("compositions"), 1);
      assert.equal(await count("assets"), 1);
      assert.equal((await q("SELECT 1 FROM vynvori_composition.assets WHERE id=$1 AND composition_id=$2", [plain.assetId, plain.compositionId])).rows.length, 1, "the asset row is intact");
      assert.deepEqual((await q("SELECT file FROM vynvori_composition_migrations.applied ORDER BY file")).rows.map(r => r.file), ["0001_composition_scene.sql", "0002_asset_access_and_limits.sql"]);
      await assert.rejects(q(down0003), /0003_storefront_tag\.sql is not applied/, "a second run refuses cleanly");
      assert.equal((await applyCompositionMigrations(client, expected)).applied, 4, "0003, 0004, 0005 and 0006 re-apply");
      assert.equal(await hasColumn(), 2);

      // 2. Tagged data: refused, with nothing dropped, until the operator states in this session that the tags were exported.
      const tagged = await compositionWith("rollback-0003-tagged", "memeskins");
      await assetWith(tagged, "rollback-0003-tagged", "memeskins");
      await q(down0006);
      await q(down0005);
      await q(down0004); // 0005 and 0004 first, so the 0003 guards below are the ones under test
      await assert.rejects(q(down0003), /refusing rollback: tagged rows exist/);
      await assert.rejects(q("SET vynvori.confirm_storefront_tag_drop = 'yes'; " + down0003), /refusing rollback: tagged rows exist/, "only the exact word 'exported' counts");
      assert.equal(await hasColumn(), 2, "a refused rollback drops nothing");
      assert.deepEqual(await triggers(), ["assets_storefront_matches", "compositions_storefront_unchanged"]);
      assert.equal((await q("SELECT storefront_id FROM vynvori_composition.compositions WHERE id=$1", [tagged])).rows[0].storefront_id, "memeskins");

      await q("SET vynvori.confirm_storefront_tag_drop = 'exported'");
      await q(down0003);
      assert.equal(await hasColumn(), 0);
      assert.equal(await count("compositions"), 2, "the rows are still there; only the tag column went");
      assert.equal(await count("assets"), 2);
      await q("RESET vynvori.confirm_storefront_tag_drop");
      assert.equal((await applyCompositionMigrations(client, expected)).applied, 4, "0003, 0004, 0005 and 0006 re-apply after a confirmed rollback");
      assert.equal((await q("SELECT count(*) AS n FROM vynvori_composition.compositions WHERE storefront_id IS NOT NULL")).rows[0].n, "0", "re-applied tags start untagged; the exported values are the operator's record");

      // 3. The confirmation is per session and does not leak: a new session without it is refused again.
      await q(down0006);
      await q(down0005);
      await q(down0004);
      await q("SET vynvori.confirm_storefront_tag_drop = 'exported'");
      await compositionWith("rollback-0003-tagged-2", "vynvori");
      const other = extraClient(); await other.connect();
      try { await assert.rejects(other.query(down0003), /refusing rollback: tagged rows exist/); } finally { await other.end().catch(() => {}); }
      await q("RESET vynvori.confirm_storefront_tag_drop");
    });

    // ---- 0004 guest object removal markers (M3-F3b). Append-only evidence that an object was handled; no access decision reads it. ----
    await t.test("0004 is pinned fourth, its SQL is additive-only (one new table, no grants, no writes), and replay applies nothing", async () => {
      await client.end().catch(() => {});
      client = await freshCompositionDatabase("ddl");
      const plan = compositionMigrationPlan();
      assert.equal(plan.migrations.length, 6);
      assert.equal(plan.migrations[3]!.file, "0004_guest_object_removals.sql");
      const expected = { database: databaseFor("ddl"), role: "synthetic", planSha256: plan.digest };
      assert.equal((await applyCompositionMigrations(client, expected)).applied, 0);
      const stripped = readFileSync(new URL("../composition-migrations/0004_guest_object_removals.sql", import.meta.url), "utf8").replace(/--.*$/gm, "");
      assert.doesNotMatch(stripped, /\b(GRANT|REVOKE|DROP|TRUNCATE\s+vynvori|DELETE\s+FROM|INSERT\s+INTO|ALTER\s+TABLE|UPDATE\s+vynvori)\b/i, "additive only: no grants, drops, alterations or writes");
      assert.equal((stripped.match(/CREATE\s+TABLE/gi) ?? []).length, 1);
      assert.equal((stripped.match(/CREATE\s+TABLE\s+vynvori_composition\.asset_object_removals\b/gi) ?? []).length, 1);
      assert.deepEqual((await q("SELECT file FROM vynvori_composition_migrations.applied ORDER BY file")).rows.map(r => r.file).slice(3, 4), ["0004_guest_object_removals.sql"]);
    });

    await t.test("0004 markers: outcome is one of three, an asset has at most one marker, the pair must name a real asset, and a marker is append-only", async () => {
      const a = await makeAsset("removal-marker-a"), b = await makeAsset("removal-marker-b");
      const mark = (assetId: string, compositionId: string, outcome: string) =>
        q("INSERT INTO vynvori_composition.asset_object_removals(asset_id, composition_id, outcome, recorded_at) VALUES ($1,$2,$3,now())", [assetId, compositionId, outcome]);
      await assert.rejects(mark(a.assetId, a.compositionId, "gone"), /violates check constraint/, "an unknown outcome is rejected");
      await assert.rejects(mark(a.assetId, a.compositionId, ""), /violates check constraint/);
      await assert.rejects(mark(a.assetId, b.compositionId, "deleted"), /foreign key/, "the (composition, asset) pair must be a real asset row");
      await assert.rejects(mark(randomUUID(), randomUUID(), "deleted"), /foreign key/);
      for (const outcome of ["deleted", "absent", "refused"]) {
        const x = await makeAsset("removal-marker-" + outcome);
        await mark(x.assetId, x.compositionId, outcome);
      }
      await mark(a.assetId, a.compositionId, "deleted");
      await assert.rejects(mark(a.assetId, a.compositionId, "absent"), /duplicate key|unique/i, "one marker per asset");
      await assert.rejects(q("UPDATE vynvori_composition.asset_object_removals SET outcome='absent' WHERE asset_id=$1", [a.assetId]));
      await assert.rejects(q("DELETE FROM vynvori_composition.asset_object_removals WHERE asset_id=$1", [a.assetId]));
      await assert.rejects(q("TRUNCATE vynvori_composition.asset_object_removals"));
      assert.equal((await q("SELECT outcome FROM vynvori_composition.asset_object_removals WHERE asset_id=$1", [a.assetId])).rows[0].outcome, "deleted", "nothing changed");
      // The asset row a marker points at stays protected: assets are immutable and a marked asset cannot be deleted from under its marker.
      await assert.rejects(q("DELETE FROM vynvori_composition.assets WHERE id=$1", [a.assetId]));
    });

    await t.test("0004 store: the collector lists only expired unowned unclaimed guest assets without a marker, and the marker is written only while the asset is still in that population", async () => {
      const url = new URL(connectionString!); url.pathname = "/" + databaseFor("ddl");
      const pool = new Pool({ connectionString: url.toString(), max: 2 });
      try {
        const store = compositionStore(pool);
        const now = new Date(), cutoff = new Date(now.getTime() - 3600_000);
        const expiredAt = (draftId: string, when: Date) => q("UPDATE vynvori_identity.guest_drafts SET expires_at=$2 WHERE id=$1", [draftId, when]);
        const old = await makeAsset("gc-old"), fresh = await makeAsset("gc-fresh"), live = await makeAsset("gc-live"), claimed = await makeAsset("gc-claimed");
        await expiredAt(old.compositionId, new Date(now.getTime() - 7200_000));     // expired before the cut-off: eligible
        await expiredAt(fresh.compositionId, new Date(now.getTime() - 60_000));     // expired but inside the grace period
        await expiredAt(claimed.compositionId, new Date(now.getTime() - 7200_000)); // expired, then claimed in M1b
        const user = randomUUID();
        await q("INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES($1,'https://issuer.test',$2)", [user, user]);
        await q("UPDATE vynvori_identity.guest_drafts SET owner_id=$2, claimed_at=now() WHERE id=$1", [claimed.compositionId, user]);
        const listed = await store.listExpiredGuestAssets({ now, expiredBefore: cutoff, limit: 10 });
        assert.deepEqual(listed.map(r => r.assetId), [old.assetId]);
        assert.equal(listed[0]!.objectKey, `private/composition/v1/${old.compositionId}/${old.hash}`);
        for (const bad of [{ now, expiredBefore: now }, { now, expiredBefore: new Date(now.getTime() + 1) }, { now, expiredBefore: new Date(Number.NaN) }])
          await assert.rejects(store.listExpiredGuestAssets({ ...bad, limit: 10 }), RangeError, "a cut-off at or after now is refused: it could reach live drafts");
        for (const bad of [0, -1, 1.5, Number.NaN]) await assert.rejects(store.listExpiredGuestAssets({ now, expiredBefore: cutoff, limit: bad }), RangeError);
        assert.deepEqual(await store.listExpiredGuestAssets({ now, expiredBefore: new Date("0000-06-01T00:00:00Z"), limit: 10 }), [], "a cut-off before year 1 matches nothing and never reaches the database");
        // Marker: refused for every asset outside the population, with nothing written.
        for (const target of [fresh, live, claimed])
          assert.equal(await store.recordObjectRemoval({ assetId: target.assetId, compositionId: target.compositionId, outcome: "deleted", now, expiredBefore: cutoff }), "not_eligible");
        assert.equal(await store.recordObjectRemoval({ assetId: old.assetId, compositionId: live.compositionId, outcome: "deleted", now, expiredBefore: cutoff }), "not_eligible", "a mismatched pair is not eligible");
        assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_composition.asset_object_removals WHERE asset_id = ANY($1::uuid[])", [[old, fresh, live, claimed].map(x => x.assetId)])).rows[0].n, 0, "nothing was written for any of them");
        await assert.rejects(store.recordObjectRemoval({ assetId: old.assetId, compositionId: old.compositionId, outcome: "gone" as never, now, expiredBefore: cutoff }), RangeError);
        assert.equal(await store.recordObjectRemoval({ assetId: old.assetId, compositionId: old.compositionId, outcome: "deleted", now, expiredBefore: cutoff }), "recorded");
        assert.equal(await store.recordObjectRemoval({ assetId: old.assetId, compositionId: old.compositionId, outcome: "absent", now, expiredBefore: cutoff }), "existing", "a second marker is success, and the first outcome stands");
        assert.equal((await q("SELECT outcome FROM vynvori_composition.asset_object_removals WHERE asset_id=$1", [old.assetId])).rows[0].outcome, "deleted");
        assert.deepEqual(await store.listExpiredGuestAssets({ now, expiredBefore: cutoff, limit: 10 }), [], "a marked asset is not listed again");
      } finally { await pool.end(); }
    });

    await t.test("rollback: 0004 is non-destructive to assets, refuses while markers exist unless exported, is session-scoped, and stays re-appliable", async () => {
      await client.end().catch(() => {});
      client = await freshCompositionDatabase("ddl");
      const down0004 = readFileSync(new URL("../composition-migrations/rollback/0004_guest_object_removals.down.sql", import.meta.url), "utf8");
      const down0005 = readFileSync(new URL("../composition-migrations/rollback/0005_quarantine_release.down.sql", import.meta.url), "utf8");
      const down0006 = readFileSync(new URL("../composition-migrations/rollback/0006_print_profile_approval_refs.down.sql", import.meta.url), "utf8");
      const plan = compositionMigrationPlan();
      const expected = { database: databaseFor("ddl"), role: "synthetic", planSha256: plan.digest };
      const tableThere = async () => (await q("SELECT to_regclass('vynvori_composition.asset_object_removals') AS r")).rows[0].r as string | null;
      const journal = async () => (await q("SELECT file FROM vynvori_composition_migrations.applied ORDER BY file")).rows.map(r => r.file);

      // 1. Empty table: no confirmation needed; assets are untouched; a second run refuses cleanly; 0004 re-applies.
      const kept = await makeAsset("rollback-0004-plain");
      await q(down0006);
      await q(down0005);
      await q(down0004);
      assert.equal(await tableThere(), null);
      assert.deepEqual((await journal()).slice(-1), ["0003_storefront_tag.sql"]);
      assert.equal((await q("SELECT 1 FROM vynvori_composition.assets WHERE id=$1", [kept.assetId])).rows.length, 1, "the asset row is intact");
      await assert.rejects(q(down0004), /0004_guest_object_removals\.sql is not applied/);
      assert.equal((await applyCompositionMigrations(client, expected)).applied, 3, "0004, 0005 and 0006 re-apply");

      // 2. With a marker: refused until exported, only the exact word counts, and a refused rollback drops nothing.
      await q("INSERT INTO vynvori_composition.asset_object_removals(asset_id, composition_id, outcome, recorded_at) VALUES ($1,$2,'deleted',now())", [kept.assetId, kept.compositionId]);
      await q(down0006);
      await q(down0005); // 0005 first, so the 0004 guards below are the ones under test
      await assert.rejects(q(down0004), /refusing rollback: removal markers exist/);
      await assert.rejects(q("SET vynvori.confirm_object_removal_drop = 'yes'; " + down0004), /refusing rollback: removal markers exist/);
      assert.notEqual(await tableThere(), null, "a refused rollback drops nothing");
      await q("SET vynvori.confirm_object_removal_drop = 'exported'");
      await q(down0004);
      assert.equal(await tableThere(), null);
      assert.equal((await q("SELECT 1 FROM vynvori_composition.assets WHERE id=$1", [kept.assetId])).rows.length, 1, "the asset row survives a confirmed rollback");
      await q("RESET vynvori.confirm_object_removal_drop");
      assert.equal((await applyCompositionMigrations(client, expected)).applied, 3, "0004, 0005 and 0006 re-apply after a confirmed rollback");
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_composition.asset_object_removals")).rows[0].n, 0, "a re-applied table starts empty");

      // 3. The confirmation is per session and does not leak.
      await q("INSERT INTO vynvori_composition.asset_object_removals(asset_id, composition_id, outcome, recorded_at) VALUES ($1,$2,'absent',now())", [kept.assetId, kept.compositionId]);
      await q(down0006);
      await q(down0005);
      await q("SET vynvori.confirm_object_removal_drop = 'exported'");
      const other = extraClient(); await other.connect();
      try { await assert.rejects(other.query(down0004), /refusing rollback: removal markers exist/); } finally { await other.end().catch(() => {}); }
      await q("RESET vynvori.confirm_object_removal_drop");
    });
  } finally {
    await client.end().catch(() => {});
  }
});
