import { readFileSync } from "node:fs";
import { Client, Pool } from "pg";
import { applyProductionMigrations, productionMigrationPlan } from "../src/production-migrations";
import { assertServerIsDisposableSynthetic } from "./commerce-fixture";

export { seedFrozenVersion } from "./commerce-fixture";

/**
 * M5 production test fixture (ADR-0031 S1). It sits on M4 S8's production runner and, like the commerce fixture, only ever touches a
 * disposable database on the loopback interface as the `synthetic` superuser. The runner accepts only `vynvori_m4_<name>_test` names
 * (`PRODUCTION_TEST_DATABASE`, M4 S8's file), so M5 databases are `vynvori_m4_m5_<name>_test`: the `m5_` infix keeps them apart from
 * M4's `vynvori_m4_<name>_test` databases. Each M5 DB test file owns exactly one name below and appends its name to the list.
 */
export const PRODUCTION_TEST_NAMES = ["fixture", "profiles", "manifests", "jobs", "jobs_race", "partner", "shipping_tables", "shipping_batches", "staff"] as const; // "staff": M5 S8
export type ProductionTestName = (typeof PRODUCTION_TEST_NAMES)[number];
export const productionDatabaseFor = (name: ProductionTestName) => `vynvori_m4_m5_${name}_test`;

/** Declared connection peaks (M5 plan section 8): one concurrency file up to 30, every other M5 DB file 5. */
export const PRODUCTION_POOL_CAPS = { concurrency: 30, standard: 5 } as const;
export const PRODUCTION_RESERVED_SUPERUSER_SLOTS = 3;

type Env = Record<string, string | undefined>;
/**
 * URL present -> run. URL absent and CI_REQUIRE_PG_TESTS=1 -> the test must FAIL (never skip). Otherwise skip, which is reported
 * NOT_RUN and never counts as a pass. `M5_TEST_POSTGRES_URL` is an optional override; CI uses `M2_CREATIVE_DATABASE_URL`.
 */
export function resolveProductionTestUrl(env: Env = process.env) {
  const url = env.M5_TEST_POSTGRES_URL || env.M2_CREATIVE_DATABASE_URL || undefined;
  const required = env.CI_REQUIRE_PG_TESTS === "1";
  return { url, required, skip: !url && !required };
}
export const productionTarget = resolveProductionTestUrl();

/** Only CI's port is accepted unless M5_TEST_POSTGRES_PORT_ACK explicitly names another one (a local throwaway server). */
export const PRODUCTION_DEFAULT_TEST_PORT = "5432";
export function assertProductionDisposableTarget(connection: string, database: string, env: Env = process.env) {
  let url: URL;
  try { url = new URL(connection); } catch { throw new Error("Refusing non-disposable database"); } // never echo the string (may hold a password)
  if (url.search !== "" || url.hash !== "" || url.port === "" || (url.port !== PRODUCTION_DEFAULT_TEST_PORT && url.port !== env.M5_TEST_POSTGRES_PORT_ACK)
    || url.hostname !== "127.0.0.1" || url.username !== "synthetic"
    || !(PRODUCTION_TEST_NAMES as readonly string[]).some(name => database === productionDatabaseFor(name as ProductionTestName))) throw new Error("Refusing non-disposable database");
  return url;
}

async function createDatabase(name: ProductionTestName, connection: string | undefined) {
  if (!connection) throw new Error("CI_REQUIRE_PG_TESTS=1 requires M5_TEST_POSTGRES_URL or M2_CREATIVE_DATABASE_URL");
  const database = productionDatabaseFor(name), url = assertProductionDisposableTarget(connection, database);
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

/** Applies the reviewed identity and composition SQL (the production journal's prerequisites) without their runners' name allow-lists. */
async function applyPrerequisites(client: Client) {
  for (const dir of ["auth-migrations", "composition-migrations"]) {
    const plan = JSON.parse(readFileSync(new URL(`../${dir}/plan.json`, import.meta.url), "utf8")) as { migrations: { file: string }[] };
    for (const migration of plan.migrations) await client.query(readFileSync(new URL(`../${dir}/${migration.file}`, import.meta.url), "utf8"));
  }
}

/** Fresh database with identity and composition only (no production yet): for runner tests. */
export async function freshProductionPrerequisitesOnly(name: ProductionTestName, connection = productionTarget.url): Promise<{ client: Client; database: string }> {
  const created = await createDatabase(name, connection);
  try { await applyPrerequisites(created.client); } catch (error) { await created.client.end().catch(() => undefined); throw error; }
  return created;
}

/** Fresh database with identity, composition and the whole production plan applied through M4 S8's runner. */
export async function freshProduction(name: ProductionTestName, connection = productionTarget.url): Promise<Client> {
  const { client, database } = await freshProductionPrerequisitesOnly(name, connection);
  try { await applyProductionMigrations(client, { database, role: "synthetic", planSha256: productionMigrationPlan().digest }); } catch (error) { await client.end().catch(() => undefined); throw error; }
  return client;
}

export async function dropProduction(name: ProductionTestName, connection = productionTarget.url) {
  if (!connection) return;
  const database = productionDatabaseFor(name), url = assertProductionDisposableTarget(connection, database); url.pathname = "/postgres";
  const admin = new Client({ connectionString: url.toString() }); await admin.connect();
  try { await assertServerIsDisposableSynthetic(admin); await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); } finally { await admin.end(); }
}

/** Pool size never exceeds the declared peak and never the server's free slots (the budget is enforced, not just declared). */
export function productionPoolBudget(serverMax: number, kind: keyof typeof PRODUCTION_POOL_CAPS) {
  const cap = PRODUCTION_POOL_CAPS[kind], budget = serverMax - PRODUCTION_RESERVED_SUPERUSER_SLOTS;
  return { max: Math.min(cap, Math.max(1, budget)), degraded: budget < cap };
}
export async function productionPool(name: ProductionTestName, kind: keyof typeof PRODUCTION_POOL_CAPS, connection = productionTarget.url) {
  if (!connection) throw new Error("no test database configured");
  const database = productionDatabaseFor(name), url = assertProductionDisposableTarget(connection, database); url.pathname = "/" + database;
  const probe = new Client({ connectionString: url.toString() }); await probe.connect();
  let serverMax: number; try { serverMax = Number((await probe.query("SHOW max_connections")).rows[0].max_connections); } finally { await probe.end(); }
  const sized = productionPoolBudget(serverMax, kind);
  const pool = new Pool({ connectionString: url.toString(), max: sized.max });
  pool.on("error", () => undefined);
  return { pool, ...sized, serverMax };
}
