import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { applyCommerceMigrations, commerceMigrationPlan, COMMERCE_TEST_DATABASE } from "../src/commerce-migrations";
import { applyProductionMigrations, productionMigrationPlan } from "../src/production-migrations";

/** Fixture allow-list (ADR-0030 S3 addendum). Later M4 steps append their file's name here. */
export const COMMERCE_TEST_NAMES = ["migrations", "store", "bff", "production", "intake", "reversal", "acceptance", "m5_intake"] as const;
export type CommerceTestName = (typeof COMMERCE_TEST_NAMES)[number];
export const databaseFor = (name: CommerceTestName) => `vynvori_m4_${name}_test`;

/** Connection budget: the store file's race pool is capped at 60; every other M4 file caps its pool at 5. */
export const POOL_CAPS = { concurrency: 60, standard: 5 } as const;
export const RESERVED_SUPERUSER_SLOTS = 3;

type Env = Record<string, string | undefined>;
/**
 * URL present -> run. URL absent and CI_REQUIRE_PG_TESTS=1 -> the test must FAIL (never skip). Otherwise skip, which is
 * reported NOT_RUN and never counts as a pass.
 */
export function resolveCommerceTestUrl(env: Env = process.env) {
  const url = env.M4_TEST_POSTGRES_URL || env.M2_CREATIVE_DATABASE_URL || undefined;
  const required = env.CI_REQUIRE_PG_TESTS === "1";
  return { url, required, skip: !url && !required };
}
export const commerceTarget = resolveCommerceTestUrl();

/** Only CI's port is accepted unless M4_TEST_POSTGRES_PORT_ACK explicitly names another one (a local throwaway server). */
export const DEFAULT_TEST_PORT = "5432";
export function assertDisposableTarget(connection: string, database: string, env: Env = process.env) {
  let url: URL;
  try { url = new URL(connection); } catch { throw new Error("Refusing non-disposable database"); } // never echo the string (may hold a password)
  if (url.search !== "" || url.hash !== "" || url.port === "" || (url.port !== DEFAULT_TEST_PORT && url.port !== env.M4_TEST_POSTGRES_PORT_ACK) || url.hostname !== "127.0.0.1" || url.username !== "synthetic" || !COMMERCE_TEST_DATABASE.test(database)
    || !(COMMERCE_TEST_NAMES as readonly string[]).some(name => database === databaseFor(name as CommerceTestName))) throw new Error("Refusing non-disposable database");
  return url;
}

/** Run on the maintenance connection BEFORE any DROP/CREATE DATABASE: the session user must be the `synthetic` superuser. */
export async function assertServerIsDisposableSynthetic(client: { query(text: string): Promise<{ rows: { u: string; su: string }[] }> }) {
  const row = (await client.query("SELECT current_user::text AS u, current_setting('is_superuser') AS su")).rows[0];
  if (!row || row.u !== "synthetic" || row.su !== "on") throw new Error("Refusing non-disposable server");
}

async function createDatabase(name: CommerceTestName, connection: string | undefined) {
  if (!connection) throw new Error("CI_REQUIRE_PG_TESTS=1 requires M4_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const database = databaseFor(name), url = assertDisposableTarget(connection, database);
  const admin = new URL(url.toString()); admin.pathname = "/postgres";
  const adminClient = new Client({ connectionString: admin.toString() }); await adminClient.connect();
  try {
    await assertServerIsDisposableSynthetic(adminClient);
    await adminClient.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await adminClient.query(`CREATE DATABASE ${database}`);
  } finally { await adminClient.end(); }
  url.pathname = "/" + database;
  const client = new Client({ connectionString: url.toString() }); await client.connect();
  return { client, database };
}

/** Applies the reviewed identity and composition SQL (the commerce prerequisites) without their runners' name allow-lists. */
async function applyPrerequisites(client: Client) {
  for (const dir of ["auth-migrations", "composition-migrations"]) {
    const plan = JSON.parse(readFileSync(new URL(`../${dir}/plan.json`, import.meta.url), "utf8")) as { migrations: { file: string }[] };
    for (const migration of plan.migrations) await client.query(readFileSync(new URL(`../${dir}/${migration.file}`, import.meta.url), "utf8"));
  }
}

/** Fresh database with identity and composition only (no commerce yet): for runner tests. */
export async function freshPrerequisitesOnly(name: CommerceTestName, connection = commerceTarget.url): Promise<{ client: Client; database: string }> {
  const created = await createDatabase(name, connection);
  try { await applyPrerequisites(created.client); } catch (error) { await created.client.end().catch(() => undefined); throw error; }
  return created;
}

/** Fresh database with identity, composition and the commerce plan applied through its runner. */
export async function freshCommerce(name: CommerceTestName, connection = commerceTarget.url): Promise<Client> {
  const { client, database } = await freshPrerequisitesOnly(name, connection);
  try { await applyCommerceMigrations(client, { database, role: "synthetic", planSha256: commerceMigrationPlan().digest }); } catch (error) { await client.end().catch(() => undefined); throw error; }
  return client;
}

/** Fresh database with identity, composition, the commerce plan and the production plan (M4 S8 order intake). */
export async function freshIntake(name: CommerceTestName, connection = commerceTarget.url): Promise<Client> {
  const client = await freshCommerce(name, connection);
  try { await applyProductionMigrations(client, { database: databaseFor(name), role: "synthetic", planSha256: productionMigrationPlan().digest }); } catch (error) { await client.end().catch(() => undefined); throw error; }
  return client;
}

export async function dropCommerce(name: CommerceTestName, connection = commerceTarget.url) {
  if (!connection) return;
  const database = databaseFor(name), url = assertDisposableTarget(connection, database); url.pathname = "/postgres";
  const admin = new Client({ connectionString: url.toString() }); await admin.connect();
  try { await assertServerIsDisposableSynthetic(admin); await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); } finally { await admin.end(); }
}

export function poolBudget(serverMax: number, kind: keyof typeof POOL_CAPS) {
  const cap = POOL_CAPS[kind], budget = serverMax - RESERVED_SUPERUSER_SLOTS;
  return { max: Math.min(cap, Math.max(1, budget)), degraded: budget < cap };
}
export async function commercePool(name: CommerceTestName, kind: keyof typeof POOL_CAPS, connection = commerceTarget.url) {
  if (!connection) throw new Error("no test database configured");
  const database = databaseFor(name), url = assertDisposableTarget(connection, database); url.pathname = "/" + database;
  const probe = new Client({ connectionString: url.toString() }); await probe.connect();
  let serverMax: number; try { serverMax = Number((await probe.query("SHOW max_connections")).rows[0].max_connections); } finally { await probe.end(); }
  const sized = poolBudget(serverMax, kind);
  const pool = new Pool({ connectionString: url.toString(), max: sized.max });
  pool.on("error", () => undefined);
  return { pool, ...sized, serverMax };
}

/** Synthetic owner + saved composition + one frozen version on storefront `vynvori`. All values are synthetic test data. */
export async function seedFrozenVersion(client: Client, storefront = "vynvori") {
  const owner = randomUUID(), composition = randomUUID(), version = randomUUID(), scene = randomUUID().replace(/-/g, "").padEnd(64, "a");
  await client.query("INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES($1,'https://synthetic.invalid',$2)", [owner, "s-" + owner]);
  await client.query("INSERT INTO vynvori_composition.print_profiles(profile_id,version,status,definition,definition_sha256) VALUES('synthetic-tee','1','synthetic_unapproved','{}',$1) ON CONFLICT DO NOTHING", ["a".repeat(64)]);
  await client.query("BEGIN");
  await client.query("INSERT INTO vynvori_composition.compositions(id,owner_user_id,product_family,print_profile_id,print_profile_version,lifecycle_state,draft_scene,draft_scene_sha256,storefront_id) VALUES($1,$2,'tee','synthetic-tee','1','saved_owned','{}',$3,$4)", [composition, owner, "b".repeat(64), storefront]);
  await client.query("INSERT INTO vynvori_composition.composition_versions(id,composition_id,version_no,scene,scene_sha256,source_asset_sha256,source_font_sha256,print_profile_id,print_profile_version,preflight_state,preflight_issues) VALUES($1,$2,1,'{}',$3,'{}','{}','synthetic-tee','1','preview_only','[]')", [version, composition, scene]);
  await client.query("COMMIT");
  return { owner, composition, version, scene, profileId: "synthetic-tee", profileVersion: "1", storefront };
}
