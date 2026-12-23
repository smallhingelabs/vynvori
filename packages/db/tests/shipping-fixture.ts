import { randomUUID } from "node:crypto";
import type { Query } from "../src/production-jobs";
import { createShippingRateTable, approveShippingRateTable } from "../src/shipping-tables";
import type { World } from "./production-jobs-fixture";

/**
 * Seeding for the M5 S13 shipping tests (ADR-0031 S13 addendum). EVERYTHING here is SYNTHETIC: the rate-table payloads carry only the two
 * fields the DATABASE reads (currency and minimumBatchLines); no rate, fee, tax, handling cost, threshold or wait ceiling of any real
 * carrier or of the founder appears, and nothing is exported from `src/`. The full table shape is exercised by the pure commerce tests.
 */
export const flagOpen = { australiaBatchEnabled: () => true };
export const flagClosed = { australiaBatchEnabled: () => false };
export const usPayload = () => ({ schemaVersion: "shipping-rate-table.v1", region: "US" });
export const auPayload = (over: Record<string, unknown> = {}) => ({ schemaVersion: "shipping-rate-table.v1", region: "AU", currency: "AUD", minimumBatchLines: 3, ...over });

export type People = Awaited<ReturnType<typeof seedShippingPeople>>;
/** Staff and customers distinct from the S6 world's identities. */
export async function seedShippingPeople(db: Query) {
  const person = async (subject: string) => String((await db.query("INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES(gen_random_uuid(),'https://synthetic.invalid',$1) RETURNING id::text AS id", [subject])).rows[0]!.id);
  return { author: await person("s13-author"), adminA: await person("s13-admin-a"), adminB: await person("s13-admin-b"), operator: await person("s13-operator"), stranger: await person("s13-stranger") };
}

/** An ISO time `n` hours from now (negative: in the past). */
export const IN = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString();

/** A created and approved table (a draft is created by `author`, verified by `adminA`). */
export async function approvedTable(db: Query, people: People, storefront: string, region: "US" | "AU", over: { payload?: Record<string, unknown>; from?: string; to?: string; verifier?: string } = {}) {
  const tableId = randomUUID();
  const created = await createShippingRateTable(db, {
    tableId, storefrontId: storefront, region, payload: over.payload ?? (region === "AU" ? auPayload() : usPayload()), source: "synthetic-quote-" + tableId.slice(0, 8),
    effectiveFrom: over.from ?? IN(-1), expiresAt: over.to ?? IN(24), actorUserId: people.author, actorRole: "fulfilment_operator",
  });
  await approveShippingRateTable(db, { tableId, actorUserId: over.verifier ?? people.adminA, actorRole: "administrator", evidenceRef: "synthetic-evidence-" + tableId.slice(0, 8) });
  return { ...created, tableId };
}

/** The test seam (see `shippableJob`): one guarded-off UPDATE of a job's state on the disposable synthetic database. */
export async function setJobState(db: Query, job: string, state: string) {
  await db.query("ALTER TABLE vynvori_production.production_jobs DISABLE TRIGGER production_jobs_update, DISABLE TRIGGER production_jobs_update_fulfilment");
  try {
    await db.query("UPDATE vynvori_production.production_jobs SET state = $2, state_reason = $3 WHERE id = $1", [job, state, state === "production_exception" ? "SYNTHETIC_EXCEPTION" : null]);
  } finally { await db.query("ALTER TABLE vynvori_production.production_jobs ENABLE ALWAYS TRIGGER production_jobs_update, ENABLE ALWAYS TRIGGER production_jobs_update_fulfilment"); }
}

let orderCounter = 0;
/**
 * A job in `printed` (or another state). Production jobs reach `printed` only through the S12 floor commands, which do not exist yet,
 * so the test seam is: a real intake, then the superuser of the DISPOSABLE synthetic database moves the state with the update guard
 * switched off for that single statement and ENABLE ALWAYS restored in a `finally`. Nothing outside tests/ does this.
 */
export async function shippableJob(db: Query, world: World, state: "printed" | "packed" | "production_exception" | "pending_asset_verification" = "printed", comp = world.approvedComposition) {
  const job = randomUUID(), order = `order_s13_${++orderCounter}_${randomUUID().slice(0, 8)}`;
  await db.query("SELECT * FROM vynvori_production.intake_production_job($1,$2,'line_1',$3,'vynvori',$4,$5,$6,$7,'synthetic-s6',$8)",
    [job, order, world.owner, randomUUID(), comp.id, comp.version, comp.sceneSha, comp.profileVersion]);
  if (state !== "pending_asset_verification") await setJobState(db, job, state);
  return { job, order };
}

/** Attach-line input with synthetic parcel facts; `over` overrides any field. */
export function lineInput(people: People, batchId: string, jobId: string, quotedRateTableId: string, over: Record<string, unknown> = {}) {
  return {
    lineId: randomUUID(), batchId, jobId, recipientRef: "recipient-ref-" + randomUUID().slice(0, 8), declaredValueMinor: 5000, currency: "AUD",
    weightGrams: 400, lengthMm: 300, widthMm: 200, heightMm: 20, customsDocumentRefs: ["customs-doc-" + randomUUID().slice(0, 8)],
    waitCeilingAt: IN(48), promisedDeliveryBy: IN(24 * 20), quotedRateTableId, actorUserId: people.operator, actorRole: "fulfilment_operator", ...over,
  };
}
