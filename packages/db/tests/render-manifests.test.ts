import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { applyProductionMigrations, productionMigrationPlan } from "../src/production-migrations";
import {
  RenderManifestError, consumeProofGrant, findRenderManifest, getPairedManifestId, getRenderManifest, issueProofGrant, linkProofToMaster, recordRenderManifest, validateProofGrant,
  type RenderManifestInput,
} from "../src/render-manifests";
import { createProofGrantService, createRenderManifestStore, productionArtifactStorage, ProductionStorageError, productionObjectKey } from "../../commerce/src/production-storage";
import { dropProduction, freshProduction, productionDatabaseFor, productionPool, productionTarget } from "./production-fixture";

// M5 S5 (ADR-0031 S5 addendum): production 0003, render artifact manifests, lineage, pairing and owner-checked single-use proof grants.
// Every id, hash and number below is SYNTHETIC. The first group always runs; the PostgreSQL group skips locally (NOT_RUN) and counts only
// when CI `db-integration` runs it.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const strip = (sql: string) => sql.replace(/--.*$/gm, "");
const noLiterals = (sql: string) => sql.replace(/'(?:[^']|'')*'/g, "''");
// 0004 (M5 S6) sits above 0003 and refuses its rollback while applied, so every rollback test takes 0004 down first (newest first).
const DOWN_0004 = () => read("../production-migrations/rollback/0004_production_job_guards.down.sql");
const DOWN_0009 = () => read("../production-migrations/rollback/0009_fulfilment_sync.down.sql"); // M5 S12: the newest, goes down first
const DOWN_0005 = () => read("../production-migrations/rollback/0005_partner_access.down.sql"); // M5 S11: above 0004, goes down before it
const DOWN_0006 = () => read("../production-migrations/rollback/0006_shipping_rate_tables_batches.down.sql"); // M5 S13: above 0005, goes down before it
const UP = () => read("../production-migrations/0003_render_artifact_manifests.sql");
const DOWN = () => read("../production-migrations/rollback/0003_render_artifact_manifests.down.sql");
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const H = (c: string) => c.repeat(64);

test("pure: production 0003 is additive, has exactly five pinned definers revoked from PUBLIC, and every guard fires under replica mode", () => {
  const sql = strip(UP());
  assert.doesNotMatch(noLiterals(sql), /\b(GRANT|DROP|DELETE\s+FROM|CREATE\s+(ROLE|USER|EXTENSION)|OWNER\s+TO|vynvori_ledger|vynvori_commerce|vynvori_support)\b/i);
  assert.doesNotMatch(sql, /\bALTER\s+TABLE\s+vynvori_(production\.production_|composition|identity)/i, "no earlier table is altered");
  assert.equal([...sql.matchAll(/CREATE TABLE vynvori_production\.(\w+)/g)].map(m => m[1]).join(), "render_artifact_manifests,render_artifact_lineage,render_manifest_pairs,render_proof_grants");
  assert.equal([...sql.matchAll(/SECURITY DEFINER/g)].length, 5);
  for (const body of sql.split(/CREATE FUNCTION/).slice(1)) assert.match(body, /SET search_path = pg_catalog, pg_temp/);
  assert.equal([...sql.matchAll(/CREATE TRIGGER/g)].length, 13, "three per immutable table, four on the grant table");
  assert.equal([...sql.matchAll(/ENABLE ALWAYS TRIGGER/g)].length, 13, "every guard on every table is ENABLE ALWAYS");
  for (const fn of ["record_render_manifest", "link_render_manifests", "issue_render_proof_grant", "validate_render_proof_grant", "consume_render_proof_grant"]) {
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION vynvori_production\\.${fn}\\([^)]*\\) FROM PUBLIC`), fn);
  }
  // The guards compare the owner of the REAL definer by its exact signature.
  assert.match(sql, /function_owner\('vynvori_production\.record_render_manifest\(uuid,text,text,uuid,text,text,text,text,text,text,text,text,bigint,integer,integer,double precision,double precision,boolean,text,integer,jsonb,jsonb,jsonb,jsonb,text\[\],text\[\]\)'\)/);
  // NULL-safe: no bare `<>` guard on a nullable owner name (a NULL passes an IF in PostgreSQL).
  assert.match(sql, /IS DISTINCT FROM vynvori_production\.function_owner/);
  assert.doesNotMatch(sql, /current_user::text\s*<>/);
  assert.match(sql, /issued \+ pg_catalog\.make_interval\(secs => p_ttl_seconds\)/, "the expiry is database time plus the caller's TTL: no default lifetime");
  assert.doesNotMatch(sql, /interval\s+'\d/i, "no hard-coded lifetime");
});

test("pure: the rollback is one guarded block, refuses on any manifest or later migration, never cascades and drops what 0003 created", () => {
  const down = strip(DOWN());
  assert.equal([...down.matchAll(/^DO \$rollback\$/gm)].length, 1, "one DO block: a failed guard is never followed by a surviving statement");
  assert.match(down, /pg_advisory_xact_lock\(742110, 6\)/);
  assert.match(down, /transaction_isolation/);
  assert.match(down, /refusing rollback: a later production migration is still applied/);
  assert.match(down, /refusing rollback: render artifact manifests exist/);
  assert.doesNotMatch(down, /\b(CASCADE|GRANT|TRUNCATE)\b/i);
  const created = new Set([...strip(UP()).matchAll(/CREATE (?:TABLE|FUNCTION) vynvori_production\.(\w+)/g)].map(m => m[1]));
  const dropped = new Set([...down.matchAll(/DROP (?:TABLE|FUNCTION) vynvori_production\.(\w+)/g)].map(m => m[1]));
  assert.deepEqual([...created].sort(), [...dropped].sort(), "the rollback drops exactly what the migration created");
});

test("pure: the plan pins 0003 and the db module never inserts, updates or deletes a table directly", () => {
  const entry = productionMigrationPlan().plan.migrations.find(m => m.file === "0003_render_artifact_manifests.sql");
  assert.equal(entry?.sha256, sha(UP()));
  const code = read("../src/render-manifests.ts").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(strip(code), /\b(INSERT\s+INTO|UPDATE\s+vynvori|DELETE\s+FROM)\b/i, "every write goes through a definer");
});

// ---- PostgreSQL -------------------------------------------------------------------------------------------------------------------------------
const pngBytes = (w: number, h: number, salt = 0) => {
  const be32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type, "latin1"), data]); return Buffer.concat([be32(data.length), body, be32(crc32(body))]); };
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", Buffer.concat([be32(w), be32(h), Buffer.from([8, 2, 0, 0, 0])])), chunk("IDAT", deflateSync(Buffer.from([salt, 0, 0, 0]))), chunk("IEND", Buffer.alloc(0))]);
};
const skip = productionTarget.skip ? "no PostgreSQL URL (NOT_RUN; counts only in CI db-integration)" : false;
const ENGINE = "vynvori-render.1+sharp.0.0.0+vips.0.0.0+ppi.1";
const ASSET = sha("synthetic-original-asset"), PROFILE_SHA = H("a");

test("PostgreSQL: manifests, lineage, pairing and proof grants (production 0003)", { skip }, async t => {
  const client = await freshProduction("manifests");
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const outsider = "m5_manifest_outsider";
  const { pool } = await productionPool("manifests", "standard");
  const fake = (): { objects: Map<string, { body: Buffer; metadata: Record<string, string> }>; sender: never } => {
    const objects = new Map<string, { body: Buffer; metadata: Record<string, string> }>();
    const err = (code: number) => Object.assign(new Error("s3"), { $metadata: { httpStatusCode: code } });
    return { objects, sender: { async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const key = String(command.input.Key), name = command.constructor.name;
      if (name === "PutObjectCommand") { if (objects.has(key)) throw err(412); objects.set(key, { body: Buffer.from(command.input.Body as Uint8Array), metadata: command.input.Metadata as Record<string, string> }); return {}; }
      const object = objects.get(key); if (!object) throw err(404);
      if (name === "HeadObjectCommand") return { ContentLength: object.body.length, Metadata: object.metadata };
      return { ContentLength: object.body.length, Metadata: object.metadata, Body: (async function* () { yield object.body; })() };
    } } as never };
  };
  try {
    // ---- up, down, up first: a fresh database holds nothing of 0003 to refuse the rollback --------------------------------------------------------
    await t.test("rollback: up, down, up; objects named, journal row removed, 0001 and 0002 untouched, 0004 taken down first", async () => {
      const objectsOf = async () => (await q("SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='vynvori_production' AND c.relname LIKE 'render_%'")).rows[0].n as number;
      assert.ok(await objectsOf() >= 4);
      await q(DOWN_0009()); // M5 S12: the newest, goes down first
      await q(DOWN_0006());
      await q(DOWN_0005());
      await q(DOWN_0004());
      await q(DOWN());
      assert.equal(await objectsOf(), 0);
      assert.equal((await q("SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='vynvori_production' AND (p.proname LIKE '%render%')")).rows[0].n, 0);
      assert.deepEqual((await q("SELECT file FROM vynvori_production_migrations.applied ORDER BY file")).rows.map(r => r.file), ["0001_production_jobs_intake.sql", "0002_print_profile_approvals.sql"]);
      assert.ok((await q("SELECT to_regclass('vynvori_production.production_jobs') AS t")).rows[0].t);
      assert.ok((await q("SELECT to_regclass('vynvori_production.print_profile_approvals') AS t")).rows[0].t);
      assert.equal((await applyProductionMigrations(client, { database: productionDatabaseFor("manifests"), role: "synthetic", planSha256: productionMigrationPlan().digest })).applied, 5, "0003, 0004, 0005, 0006 and 0009 re-apply");
      assert.ok(await objectsOf() >= 4);
    });

    // ---- seed: owner, composition, one asset, one frozen version pinning it, a profile row and jobs ------------------------------------------------
    const owner = randomUUID(), otherOwner = randomUUID(), composition = randomUUID(), version = randomUUID(), assetId = randomUUID(), scene = sha("synthetic-scene");
    await q("INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES($1,'https://synthetic.invalid',$2),($3,'https://synthetic.invalid',$4)", [owner, "s-" + owner, otherOwner, "s-" + otherOwner]);
    await q("INSERT INTO vynvori_composition.print_profiles(profile_id,version,status,definition,definition_sha256) VALUES('synthetic-tee','1','synthetic_unapproved','{}',$1)", [PROFILE_SHA]);
    await q("INSERT INTO vynvori_composition.compositions(id,owner_user_id,product_family,print_profile_id,print_profile_version,lifecycle_state,draft_scene,draft_scene_sha256,storefront_id) VALUES($1,$2,'tee','synthetic-tee','1','saved_owned','{}',$3,'vynvori')", [composition, owner, H("b")]);
    await q("INSERT INTO vynvori_composition.assets(id,composition_id,kind,object_key,sha256,mime,byte_size,width_px,height_px,storefront_id) VALUES($1,$2,'customer_original',$3,$4,'image/png',100,10,10,'vynvori')", [assetId, composition, `private/composition/v1/${randomUUID()}/${ASSET}`, ASSET]);
    await q("INSERT INTO vynvori_composition.composition_versions(id,composition_id,version_no,scene,scene_sha256,source_asset_sha256,source_font_sha256,print_profile_id,print_profile_version,preflight_state,preflight_issues) VALUES($1,$2,1,'{}',$3,ARRAY[$4]::text[],'{}','synthetic-tee','1','preview_only','[]')", [version, composition, scene, ASSET]);
    const intake = async (order: string, line: string) => {
      const job = randomUUID();
      await q("SELECT * FROM vynvori_production.intake_production_job($1,$2,$3,$4,'vynvori',$5,$6,$7,$8,'synthetic-tee','1')", [job, order, line, owner, randomUUID(), composition, version, scene]);
      return job;
    };
    const job1 = await intake("order_1", "line_1"), job2 = await intake("order_2", "line_1"), job3 = await intake("order_3", "line_1");

    const asOutsider = async (body: () => Promise<void>) => { await q("BEGIN"); try { await q(`SET LOCAL ROLE ${outsider}`); await body(); } finally { await q("ROLLBACK"); } };
    let counter = 0;
    const build = (job: string, over: { variant?: "qa_proof" | "print_master"; key?: string; artifact?: Buffer; hardErrors?: RenderManifestInput["hardErrors"]; manifest?: Record<string, unknown>; derivatives?: string[]; originals?: string[]; engine?: string } = {}): RenderManifestInput => {
      const artifact = over.artifact ?? pngBytes(8, 8, ++counter % 250), hard = over.hardErrors ?? [];
      return {
        manifest: {
          schemaVersion: "print-manifest.v1", productionJobId: job, storefrontId: "vynvori", outputVariant: over.variant ?? "qa_proof", compositionVersionId: version, sceneSha256: scene,
          printProfileId: "synthetic-tee", printProfileVersion: "1", profileDefinitionSha256: PROFILE_SHA, preflightReportSha256: H("8"), renderIdempotencyKey: over.key ?? sha("key-" + counter),
          engineVersion: over.engine ?? ENGINE, lineage: { originalSha256s: over.originals ?? [ASSET], derivativeSha256s: over.derivatives ?? [] },
          artifact: { sha256: sha(artifact), format: "png", pxWidth: 8, pxHeight: 8, widthMm: 99.5, heightMm: 120.25, hasAlpha: true, colourProfile: "srgb", coveragePpm: 4321 },
          rasterLayers: [{ layerId: "layer-1", sourceAssetSha256: ASSET, printedWidthMm: 50, printedHeightMm: 50, effectivePpi: 300 }], ...over.manifest,
        } as never,
        artifactBytes: artifact.length, assetFacts: [{ sha256: ASSET, format: "png", widthPx: 10 }], warnings: [],
        hardErrors: hard,
      };
    };
    const hardIssue = { code: "LOW_EFFECTIVE_PPI", severity: "hard", zoneId: null, layerId: null, detail: null } as const;
    const refused = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (e: unknown) => e instanceof RenderManifestError && e.code === code, code);

    await t.test("record: one immutable manifest per (job, key); lineage and measured facts round-trip; a replay is idempotent", async () => {
      const input = build(job1, { key: H("1"), derivatives: [H("d")] });
      const first = await recordRenderManifest(client, input);
      assert.equal(first.created, true);
      const stored = (await getRenderManifest(client, first.manifestId))!;
      assert.equal(stored.manifest.manifestId, first.manifestId);
      assert.equal(stored.renderState, "rendered");
      assert.deepEqual(stored.manifest.lineage, { originalSha256s: [ASSET], derivativeSha256s: [H("d")] });
      assert.deepEqual(stored.manifest.artifact, input.manifest.artifact);
      assert.deepEqual(stored.manifest.rasterLayers, input.manifest.rasterLayers);
      assert.equal(stored.manifest.storefrontId, "vynvori"); assert.equal(stored.manifest.productionJobId, job1);
      assert.equal(stored.artifactBytes, input.artifactBytes);
      assert.deepEqual(stored.assetFacts, input.assetFacts);
      assert.deepEqual(await recordRenderManifest(client, input), { manifestId: first.manifestId, created: false });
      assert.equal((await findRenderManifest(client, job1, H("1")))!.manifest.manifestId, first.manifestId);
      assert.equal(await findRenderManifest(client, job2, H("1")), null, "the key is per job");
      assert.equal(await getRenderManifest(client, randomUUID()), null);
      assert.equal(await getRenderManifest(client, "not-a-uuid"), null);
      // The same content under another job is its own manifest (jobs are separate lineages) with the same artifact.
      const other = await recordRenderManifest(client, { ...input, manifest: { ...input.manifest, productionJobId: job2 } });
      assert.equal(other.created, true); assert.notEqual(other.manifestId, first.manifestId);
    });

    await t.test("replay: the same key with a different artifact hash is REPLAY_HASH_MISMATCH and any other difference is REPLAY_CONTENT_MISMATCH", async () => {
      const key = H("2");
      await recordRenderManifest(client, build(job1, { key }));
      const before = (await q("SELECT count(*)::int AS n FROM vynvori_production.render_artifact_manifests")).rows[0].n;
      await refused(recordRenderManifest(client, build(job1, { key, artifact: pngBytes(8, 8, 251) })), "REPLAY_HASH_MISMATCH");
      const same = build(job1, { key });
      const stored = (await findRenderManifest(client, job1, key))!;
      const exact = { manifest: { ...same.manifest, artifact: stored.manifest.artifact }, artifactBytes: stored.artifactBytes, assetFacts: same.assetFacts, warnings: [], hardErrors: [] } satisfies RenderManifestInput;
      assert.equal((await recordRenderManifest(client, exact)).created, false, "identical content is a replay");
      await refused(recordRenderManifest(client, { ...exact, manifest: { ...exact.manifest, preflightReportSha256: H("9") } }), "REPLAY_CONTENT_MISMATCH");
      await refused(recordRenderManifest(client, { ...exact, assetFacts: [{ sha256: ASSET, format: "webp" }] }), "REPLAY_CONTENT_MISMATCH");
      await refused(recordRenderManifest(client, { ...exact, manifest: { ...exact.manifest, lineage: { originalSha256s: [ASSET], derivativeSha256s: [H("e")] } } }), "REPLAY_CONTENT_MISMATCH");
      assert.equal((await q("SELECT count(*)::int AS n FROM vynvori_production.render_artifact_manifests")).rows[0].n, before, "nothing merged, nothing overwritten");
    });

    await t.test("the database, not the caller, decides the bindings: storefront, version, scene, profile, definition hash, originals, cancelled job", async () => {
      const bad = (manifest: Record<string, unknown>) => refused(recordRenderManifest(client, build(job1, { manifest })), "BINDING_MISMATCH");
      await bad({ storefrontId: "memeskins" });
      await bad({ sceneSha256: H("f") });
      await bad({ compositionVersionId: randomUUID() });
      await bad({ printProfileId: "other-profile" });
      await bad({ printProfileVersion: "2" });
      await bad({ profileDefinitionSha256: H("c") });
      await refused(recordRenderManifest(client, build(job1, { originals: [H("e")] })), "BINDING_MISMATCH"); // not the frozen version's source asset
      await refused(recordRenderManifest(client, build(job1, { originals: [ASSET, H("f")].sort() })), "BINDING_MISMATCH");
      await refused(recordRenderManifest(client, build(randomUUID())), "JOB_NOT_FOUND");
      await refused(recordRenderManifest(client, build(job1, { derivatives: [H("e"), H("d")] })), "MANIFEST_INVALID"); // derivatives must be sorted and unique
      await refused(recordRenderManifest(client, build(job1, { manifest: { artifact: { sha256: "xyz" } } })), "MANIFEST_INVALID");
      await refused(recordRenderManifest(client, { ...build(job1), hardErrors: [{ ...hardIssue, severity: "advisory" }] as never }), "MANIFEST_INVALID");
      await q("SELECT vynvori_production.cancel_production_jobs_before_release('order_3', 'ORDER_CANCELED')");
      await refused(recordRenderManifest(client, build(job3)), "BINDING_MISMATCH");
    });

    await t.test("a proof cannot reuse a master's artifact hash, derivative hashes must be sorted and unique", async () => {
      const dupJob = await intake("order_dup", "line_1");
      const masterBytes = pngBytes(8, 8, 200);
      await recordRenderManifest(client, build(dupJob, { variant: "print_master", key: sha("dup-master"), artifact: masterBytes }));
      await assert.rejects(recordRenderManifest(client, build(dupJob, { variant: "qa_proof", key: sha("dup-proof"), artifact: masterBytes })), (e: unknown) => e instanceof RenderManifestError && e.code === "BINDING_MISMATCH");
      // The same variant replaying the same bytes under the same key is still an idempotent replay.
      assert.equal((await recordRenderManifest(client, build(dupJob, { variant: "print_master", key: sha("dup-master"), artifact: masterBytes }))).created, false);
      const [low, high] = [H("1"), H("2")];
      await assert.rejects(recordRenderManifest(client, build(dupJob, { key: sha("unsorted"), derivatives: [high, low] })), (e: unknown) => e instanceof RenderManifestError);
      await assert.rejects(recordRenderManifest(client, build(dupJob, { key: sha("dupes"), derivatives: [low, low] })), (e: unknown) => e instanceof RenderManifestError);
      // Even if a proof row somehow carried a master's hash (a second job here), no grant is issued for it.
      const shared = pngBytes(8, 8, 201);
      await recordRenderManifest(client, build(dupJob, { variant: "print_master", key: sha("grant-master"), artifact: shared }));
      const other = await recordRenderManifest(client, build(job1, { variant: "qa_proof", key: sha("grant-proof"), artifact: shared }));
      assert.equal(await issueProofGrant(client, { grantId: randomUUID(), tokenHash: H("9"), manifestId: other.manifestId, ownerUserId: owner, ttlSeconds: 60 }), null);
    });

    await t.test("blocked renders are recorded as blocked and are never grantable", async () => {
      const blocked = await recordRenderManifest(client, build(job1, { hardErrors: [hardIssue] }));
      assert.equal((await getRenderManifest(client, blocked.manifestId))!.renderState, "blocked");
      assert.equal(await issueProofGrant(client, { grantId: randomUUID(), tokenHash: H("1"), manifestId: blocked.manifestId, ownerUserId: owner, ttlSeconds: 60 }), null);
    });

    await t.test("immutability: no update, delete or truncate, even under replica mode; only the definers write; a missing definer fails closed", async () => {
      await q(`CREATE ROLE ${outsider} NOLOGIN`);
      await q(`GRANT USAGE ON SCHEMA vynvori_production TO ${outsider}`);
      await q(`GRANT INSERT, UPDATE, DELETE, SELECT ON vynvori_production.render_artifact_manifests, vynvori_production.render_artifact_lineage, vynvori_production.render_manifest_pairs, vynvori_production.render_proof_grants TO ${outsider}`);
      const insertManifest = (key: string) => q(
        `INSERT INTO vynvori_production.render_artifact_manifests(id,production_job_id,storefront_id,output_variant,composition_version_id,scene_sha256,print_profile_id,print_profile_version,profile_definition_sha256,preflight_report_sha256,render_idempotency_key,engine_version,render_state,artifact_sha256,artifact_bytes,px_width,px_height,width_mm,height_mm,has_alpha,colour_profile,coverage_ppm,raster_layers,asset_facts,warnings,hard_errors)
         VALUES(gen_random_uuid(),$1,'vynvori','qa_proof',$2,$3,'synthetic-tee','1',$4,$5,$6,$7,'rendered',$8,10,8,8,1,1,true,'srgb',0,'[]','[]','[]','[]')`, [job1, version, scene, PROFILE_SHA, H("8"), key, ENGINE, H("7")]);
      await asOutsider(async () => { await assert.rejects(insertManifest(H("3")), /only record_render_manifest may write them/); });
      await asOutsider(async () => { await assert.rejects(q("UPDATE vynvori_production.render_artifact_manifests SET render_state='blocked'"), /append-only/); });
      await asOutsider(async () => { await assert.rejects(q("INSERT INTO vynvori_production.render_artifact_lineage(manifest_id,relation,ref_sha256) SELECT id,'original',$1 FROM vynvori_production.render_artifact_manifests LIMIT 1", [H("5")]), /only record_render_manifest may write them/); });
      await asOutsider(async () => { await assert.rejects(q("INSERT INTO vynvori_production.render_manifest_pairs(proof_manifest_id,master_manifest_id) SELECT a.id,b.id FROM vynvori_production.render_artifact_manifests a, vynvori_production.render_artifact_manifests b WHERE a.id<>b.id LIMIT 1"), /only link_render_manifests may write them/); });
      await asOutsider(async () => { await assert.rejects(q("SELECT * FROM vynvori_production.record_render_manifest($1,'qa_proof','vynvori',$2,$3,'synthetic-tee','1',$4,$5,$6,$7,$8,10,8,8,1,1,true,'srgb',0,'[]','[]','[]','[]',ARRAY[$9]::text[],ARRAY[]::text[])", [job1, version, scene, PROFILE_SHA, H("8"), H("4"), ENGINE, H("7"), ASSET]), /permission denied for function/); });
      // The owner of the definers (the synthetic role here) is admitted by the guard, so the table rules themselves must hold.
      await assert.rejects(q("UPDATE vynvori_production.render_artifact_manifests SET render_state='blocked'"), /append-only/);
      await assert.rejects(q("UPDATE vynvori_production.render_artifact_lineage SET ref_sha256=$1", [H("5")]), /append-only/);
      await assert.rejects(q("DELETE FROM vynvori_production.render_artifact_manifests"), /append-only/);
      await assert.rejects(q("TRUNCATE vynvori_production.render_artifact_manifests CASCADE"), /append-only/);
      await assert.rejects(q("TRUNCATE vynvori_production.render_artifact_lineage"), /append-only/);
      for (const [statement, note] of [["UPDATE vynvori_production.render_artifact_manifests SET render_state='blocked'", "ENABLE ALWAYS: replica mode does not bypass"], ["DELETE FROM vynvori_production.render_artifact_lineage", "delete under replica mode"]] as const) {
        await q("BEGIN");
        try {
          await q("SET LOCAL session_replication_role = replica");
          await assert.rejects(q(statement), /append-only/, note);
        } finally { await q("ROLLBACK"); }
      }
      // A guard whose definer is missing refuses everything: it fails closed, never open.
      await q("BEGIN");
      try {
        await q("DROP FUNCTION vynvori_production.record_render_manifest(uuid,text,text,uuid,text,text,text,text,text,text,text,text,bigint,integer,integer,double precision,double precision,boolean,text,integer,jsonb,jsonb,jsonb,jsonb,text[],text[])");
        await assert.rejects(insertManifest(H("6")), /only record_render_manifest may write them/);
      } finally { await q("ROLLBACK"); }
    });

    await t.test("pairing: one proof with one master of the same job, scene, profile and engine; idempotent; nothing else links", async () => {
      const proof = await recordRenderManifest(client, build(job2, { key: sha("a1"), variant: "qa_proof" }));
      const master = await recordRenderManifest(client, build(job2, { key: sha("a2"), variant: "print_master" }));
      const otherJob = await recordRenderManifest(client, build(job1, { key: sha("a3"), variant: "print_master" }));
      const otherEngine = await recordRenderManifest(client, build(job2, { key: sha("a4"), variant: "print_master", engine: "vynvori-render.1+sharp.9.9.9+vips.0.0.0+ppi.1" }));
      assert.equal(await getPairedManifestId(client, proof.manifestId), null);
      assert.equal(await linkProofToMaster(client, proof.manifestId, master.manifestId), true);
      assert.equal(await linkProofToMaster(client, proof.manifestId, master.manifestId), false, "idempotent");
      assert.equal(await getPairedManifestId(client, proof.manifestId), master.manifestId);
      assert.equal(await getPairedManifestId(client, master.manifestId), proof.manifestId);
      await refused(linkProofToMaster(client, proof.manifestId, otherJob.manifestId), "BINDING_MISMATCH");
      await refused(linkProofToMaster(client, proof.manifestId, otherEngine.manifestId), "BINDING_MISMATCH");
      await refused(linkProofToMaster(client, master.manifestId, proof.manifestId), "BINDING_MISMATCH"); // wrong way round
      await refused(linkProofToMaster(client, proof.manifestId, proof.manifestId), "BINDING_MISMATCH");
      await refused(linkProofToMaster(client, randomUUID(), master.manifestId), "JOB_NOT_FOUND");
      const proof2 = await recordRenderManifest(client, build(job2, { key: sha("a5"), variant: "qa_proof" }));
      await assert.rejects(linkProofToMaster(client, proof2.manifestId, master.manifestId), (e: { code?: string }) => e.code === "23505", "a master has one proof");
      await assert.rejects(q("UPDATE vynvori_production.render_manifest_pairs SET master_manifest_id=$1", [otherEngine.manifestId]), /append-only/);
    });

    // ---- proof grants -------------------------------------------------------------------------------------------------------------------------
    const proofOf = async (job: string) => (await recordRenderManifest(client, build(job, { variant: "qa_proof" }))).manifestId;
    const masterOf = async (job: string) => (await recordRenderManifest(client, build(job, { variant: "print_master" }))).manifestId;
    const tokenHash = () => sha(randomUUID());
    const mint = (manifestId: string, ownerUserId: string, hash = tokenHash(), ttlSeconds = 600) => issueProofGrant(client, { grantId: randomUUID(), tokenHash: hash, manifestId, ownerUserId, ttlSeconds }).then(grant => ({ grant, hash }));

    await t.test("grants: issued only for a rendered proof of the caller's own job; a master, a foreign owner and an unknown id are all the same null", async () => {
      const proof = await proofOf(job1), master = await masterOf(job1);
      const ok = await mint(proof, owner);
      assert.ok(ok.grant); assert.ok(ok.grant!.expiresAt.getTime() > Date.now());
      assert.equal((await mint(master, owner)).grant, null, "a print master can never be granted");
      assert.equal((await mint(proof, otherOwner)).grant, null, "another owner gets nothing, not an error");
      assert.equal((await mint(randomUUID(), owner)).grant, null);
      await refused(mint(proof, owner, tokenHash(), 0), "GRANT_INVALID");
      await refused(mint(proof, owner, "short"), "GRANT_INVALID");
      await assert.rejects(q("SELECT * FROM vynvori_production.issue_render_proof_grant($1,$2,$3,$4,NULL)", [randomUUID(), tokenHash(), proof, owner]), /positive TTL/);
      const stored = (await q("SELECT token_hash FROM vynvori_production.render_proof_grants WHERE grant_id=$1", [ok.grant!.grantId])).rows[0];
      assert.equal(stored.token_hash, ok.hash, "only the hash is stored");
    });

    await t.test("grants: validate spends nothing; consume is single use; a wrong owner or token gets null and leaves the grant spendable", async () => {
      const proof = await proofOf(job1), { hash } = await mint(proof, owner);
      const manifest = (await getRenderManifest(client, proof))!;
      assert.deepEqual(await validateProofGrant(client, hash, proof, owner), { artifactSha256: manifest.manifest.artifact.sha256, artifactBytes: manifest.artifactBytes });
      assert.ok(await validateProofGrant(client, hash, proof, owner), "validate again: nothing was spent");
      assert.equal(await validateProofGrant(client, hash, proof, otherOwner), null);
      assert.equal(await consumeProofGrant(client, hash, proof, otherOwner), null, "a different principal presenting the token gets nothing");
      assert.equal(await consumeProofGrant(client, sha("wrong"), proof, owner), null);
      assert.equal(await consumeProofGrant(client, hash, await proofOf(job2), owner), null, "the grant belongs to one manifest");
      assert.ok(await consumeProofGrant(client, hash, proof, owner), "still spendable by its owner");
      assert.equal(await consumeProofGrant(client, hash, proof, owner), null, "single use");
      assert.equal(await validateProofGrant(client, hash, proof, owner), null);
      assert.equal(await validateProofGrant(client, "bad", proof, owner), null);
    });

    await t.test("grants: concurrent redeems have exactly one winner", async () => {
      const proof = await proofOf(job1), { hash } = await mint(proof, owner);
      const results = await Promise.all(Array.from({ length: 5 }, () => consumeProofGrant(pool, hash, proof, owner)));
      assert.equal(results.filter(Boolean).length, 1);
    });

    await t.test("grants: expired and cancelled-job grants are refused; the table is write-once through its definers", async () => {
      const proof = await proofOf(job2);
      const short = await mint(proof, owner, tokenHash(), 1);
      assert.ok(await validateProofGrant(client, short.hash, proof, owner));
      await new Promise(resolve => setTimeout(resolve, 1300));
      assert.equal(await validateProofGrant(client, short.hash, proof, owner), null, "expired");
      assert.equal(await consumeProofGrant(client, short.hash, proof, owner), null);
      // Direct writes: only redeemed_at may move, once, and only through consume_render_proof_grant.
      const live = await mint(proof, owner);
      const grantId = live.grant!.grantId;
      await assert.rejects(q("UPDATE vynvori_production.render_proof_grants SET expires_at = expires_at + interval '1 day' WHERE grant_id=$1", [grantId]), /only redeemed_at may change/);
      await assert.rejects(q("DELETE FROM vynvori_production.render_proof_grants WHERE grant_id=$1", [grantId]), /append-only/);
      await assert.rejects(q("TRUNCATE vynvori_production.render_proof_grants"), /append-only/);
      await asOutsider(async () => { await assert.rejects(q("UPDATE vynvori_production.render_proof_grants SET redeemed_at = now() WHERE grant_id=$1", [grantId]), /only consume_render_proof_grant may redeem/); });
      await asOutsider(async () => { await assert.rejects(q("INSERT INTO vynvori_production.render_proof_grants(grant_id,token_hash,manifest_id,owner_user_id,expires_at) VALUES(gen_random_uuid(),$1,$2,$3,now()+interval '1 hour')", [tokenHash(), proof, owner]), /only issue_render_proof_grant may create/); });
      assert.ok(await consumeProofGrant(client, live.hash, proof, owner));
      await assert.rejects(q("UPDATE vynvori_production.render_proof_grants SET redeemed_at = now() WHERE grant_id=$1", [grantId]), /redeemed_at moves once/);
      // A job cancelled after the grant was issued no longer serves its proof.
      const job4 = await intake("order_4", "line_1"), proof4 = await proofOf(job4), pending = await mint(proof4, owner);
      assert.ok(await validateProofGrant(client, pending.hash, proof4, owner));
      await q("SELECT vynvori_production.cancel_production_jobs_before_release('order_4', 'ORDER_CANCELED')");
      assert.equal(await validateProofGrant(client, pending.hash, proof4, owner), null);
      assert.equal((await mint(proof4, owner)).grant, null);
    });

    await t.test("end to end through the commerce store and grant service (fake object storage): manifest, lineage, grant, redeem once, never a master", async () => {
      const s3 = fake(), storage = productionArtifactStorage({ M2_ENV: "local", M2_R2_ACCOUNT_ID: "a".repeat(32), M2_R2_BUCKET: "vynvori-staging-test" } as never, s3.sender);
      const job = await intake("order_5", "line_1");
      const store = createRenderManifestStore({
        repository: { record: input => recordRenderManifest(pool, input), find: (j, k) => findRenderManifest(pool, j, k) }, storage,
        job: { productionJobId: job, storefrontId: "vynvori" as never, profileDefinitionSha256: PROFILE_SHA, preflightReportSha256: H("8") },
      });
      const write = (variant: "qa_proof" | "print_master", salt: number, key: string) => {
        const bytes = pngBytes(8, 8, salt), built = build(job, { variant, key, artifact: bytes });
        const { productionJobId: _job, storefrontId: _store, profileDefinitionSha256: _profile, preflightReportSha256: _preflight, ...measured } = built.manifest as Record<string, unknown>;
        return { bytes, write: { result: { schemaVersion: "render-result.v1" as const, state: "rendered" as const, artifactManifestId: `render:${key}`, sha256: sha(bytes), pxWidth: 8, pxHeight: 8, warnings: [], hardErrors: [], engineVersion: ENGINE }, manifest: measured, assetFacts: built.assetFacts, artifact: bytes } };
      };
      const proof = write("qa_proof", 41, sha("b1")), master = write("print_master", 42, sha("b2"));
      const storedProof = await store.putOnce(sha("b1"), proof.write as never), storedMaster = await store.putOnce(sha("b2"), master.write as never);
      assert.equal(storedProof.kind, "stored");
      assert.ok(s3.objects.has(productionObjectKey("qa_proof", sha(proof.bytes))) && s3.objects.has(productionObjectKey("print_master", sha(master.bytes))));
      assert.equal((await store.putOnce(sha("b1"), proof.write as never)).kind, "exists");
      await assert.rejects(store.putOnce(sha("b1"), write("qa_proof", 43, sha("b1")).write as never), (e: unknown) => e instanceof ProductionStorageError && e.code === "REPLAY_HASH_MISMATCH");
      assert.equal((await store.get(sha("b1")))!.result.artifactManifestId, storedProof.record.result.artifactManifestId);
      assert.equal(await linkProofToMaster(pool, storedProof.record.result.artifactManifestId, storedMaster.record.result.artifactManifestId), true);

      const service = createProofGrantService({
        ttlSeconds: 600, storage,
        repository: { issue: i => issueProofGrant(pool, i), validate: (h, m, o) => validateProofGrant(pool, h, m, o), consume: (h, m, o) => consumeProofGrant(pool, h, m, o) },
      });
      const proofId = storedProof.record.result.artifactManifestId, masterId = storedMaster.record.result.artifactManifestId;
      const notFound = (e: unknown) => e instanceof ProductionStorageError && e.code === "NOT_FOUND";
      await assert.rejects(service.mint(masterId, owner), notFound, "a master is never granted, even to its own owner");
      await assert.rejects(service.mint(proofId, otherOwner), notFound, "cross-owner is NOT_FOUND");
      const { token } = await service.mint(proofId, owner);
      await assert.rejects(service.redeem(proofId, otherOwner, token), notFound, "a stolen token in another principal's hands");
      await assert.rejects(service.redeem(masterId, owner, token), notFound, "the token does not open the master");
      const served = await service.redeem(proofId, owner, token);
      assert.deepEqual(Buffer.from(served.bytes), proof.bytes);
      await assert.rejects(service.redeem(proofId, owner, token), notFound, "single use");
      // A storage failure never burns a grant.
      const { token: second } = await service.mint(proofId, owner);
      const objectKey = productionObjectKey("qa_proof", sha(proof.bytes)), kept = s3.objects.get(objectKey)!;
      s3.objects.delete(objectKey);
      await assert.rejects(service.redeem(proofId, owner, second), (e: unknown) => e instanceof ProductionStorageError && e.code === "STORAGE_UNAVAILABLE");
      s3.objects.set(objectKey, kept);
      assert.deepEqual(Buffer.from((await service.redeem(proofId, owner, second)).bytes), proof.bytes, "the grant survived the outage");
      // Lineage reached the database through the store.
      assert.deepEqual((await q("SELECT relation, ref_sha256 FROM vynvori_production.render_artifact_lineage WHERE manifest_id=$1 ORDER BY relation", [proofId])).rows, [{ relation: "original", ref_sha256: ASSET }]);
    });

    await t.test("rollback refuses while a later migration or any manifest exists and drops nothing", async () => {
      await assert.rejects(q(DOWN()), /later production migration/, "0004 is applied above 0003");
      await q("INSERT INTO vynvori_production_migrations.applied(file,sha256) VALUES('0006_later.sql',$1)", ["1".repeat(64)]);
      await assert.rejects(q(DOWN()), /later production migration/);
      await q("DELETE FROM vynvori_production_migrations.applied WHERE file='0006_later.sql'");
      // By now the jobs above carry 0004 history, so 0004 itself refuses to go down and 0003's manifests check cannot be reached honestly through
      // the journal. This database is disposable and this is its last test: hide 0004's journal row to reach the manifests refusal, then restore it.
      // M5 S11 and S13: 0005 and 0006 sit above 0004 the same way, so their journal rows are hidden too. M5 S12: and 0009 above them.
      const hidden = (await q("SELECT file, sha256 FROM vynvori_production_migrations.applied WHERE file IN ('0004_production_job_guards.sql','0005_partner_access.sql','0006_shipping_rate_tables_batches.sql','0009_fulfilment_sync.sql')")).rows;
      assert.equal(hidden.length, 4);
      await q("DELETE FROM vynvori_production_migrations.applied WHERE file IN ('0004_production_job_guards.sql','0005_partner_access.sql','0006_shipping_rate_tables_batches.sql','0009_fulfilment_sync.sql')");
      try { await assert.rejects(q(DOWN()), /render artifact manifests exist/); } finally {
        for (const row of hidden) await q("INSERT INTO vynvori_production_migrations.applied(file,sha256) VALUES($1,$2)", [row.file, row.sha256]);
      }
      assert.ok((await q("SELECT to_regclass('vynvori_production.render_artifact_manifests') AS t")).rows[0].t, "a refused rollback drops nothing");
    });
  } finally {
    await q(`DROP OWNED BY ${outsider}`).catch(() => undefined);
    await q(`DROP ROLE IF EXISTS ${outsider}`).catch(() => undefined);
    await pool.end().catch(() => undefined);
    await client.end();
    await dropProduction("manifests");
  }
});
