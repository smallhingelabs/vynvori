import { createHash, randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { PREFLIGHT_CHECK_CODES } from "@vynvori/contracts/print-profile-v2";
import type { MedusaPaymentStateV1 } from "@vynvori/contracts/commerce-internal";
import type { RightsDecisionPort } from "@vynvori/contracts/production-internal";
import { recordPrintProfileApproval, storePrintProfileV2 } from "../src/print-profiles";
import { linkProofToMaster, recordRenderManifest } from "../src/render-manifests";
import { recordPreflight, startPreflight, type Query, type ReleaseDeps } from "../src/production-jobs";

/**
 * Seeding for the M5 S6 job-store tests (production-jobs.test.ts and production-jobs-race.test.ts). EVERYTHING here is SYNTHETIC: ids,
 * hashes, prices, ages and profile numbers are test data, none is a founder or supplier value, and nothing is exported from `src/`.
 * The print-release flag is a test-injected evaluator; no file sets the real flag.
 */
export const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const H = (c: string) => c.repeat(64);
export const SYNTHETIC_PAYMENT_MAX_AGE_SECONDS = 300;
export const SYNTHETIC_STEP_UP_MAX_AGE_SECONDS = 300;
const ENGINE = "vynvori-render.1+sharp.0.0.0+vips.0.0.0+ppi.1";
const SYNTHETIC_CHECKS = Object.fromEntries(PREFLIGHT_CHECK_CODES.map(code => [code, code === "LOW_EFFECTIVE_PPI" ? "hard" : "advisory"]));
const profile = (version: string, approved: boolean) => ({
  schemaVersion: "print-profile.v2", profileId: "synthetic-s6", version, status: approved ? "supplier_approved" : "draft_unapproved", supplierRef: "synthetic-supplier",
  label: "Synthetic S6 profile", productFamily: "synthetic-tee",
  zones: [{ zoneId: "zone-a", widthMm: 100, heightMm: 120, safeMarginMm: 5, bleedMm: 2, platenWidthMm: null, platenHeightMm: null }],
  minEffectivePpi: 111, minEffectivePpiBasis: "synthetic basis", acceptedFormats: ["png"], colour: { kind: "srgb" },
  transparentBackground: "required", whiteUnderbase: "supplier_generates", checks: { ...SYNTHETIC_CHECKS }, smallStrokeMinMm: 1,
  approvalRef: approved ? "synthetic-approval-" + version : null, approvalSha256: approved ? H("d") : null,
});

let salt = 0;
export const pngBytes = () => {
  const be32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type, "latin1"), data]); return Buffer.concat([be32(data.length), body, be32(crc32(body))]); };
  const s = ++salt;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", Buffer.concat([be32(8), be32(8), Buffer.from([8, 2, 0, 0, 0])])),
    chunk("IDAT", deflateSync(Buffer.from([s & 255, (s >> 8) & 255, 0, 0]))), chunk("IEND", Buffer.alloc(0))]);
};

export type World = Awaited<ReturnType<typeof seedWorld>>;

/** Profiles (one supplier-approved and recorded, one draft), people, one composition per profile with a frozen version, an asset and a font. */
export async function seedWorld(db: Query) {
  const person = async (subject: string) => String((await db.query("INSERT INTO vynvori_identity.profiles(id,issuer,subject) VALUES(gen_random_uuid(),'https://synthetic.invalid',$1) RETURNING id::text AS id", [subject])).rows[0]!.id);
  const owner = await person("s6-owner"), reviewerA = await person("s6-reviewer-a"), reviewerB = await person("s6-reviewer-b"), operator = await person("s6-operator");
  const approved = await storePrintProfileV2(db, profile("1", true));
  await recordPrintProfileApproval(db, {
    schemaVersion: "print-profile-approval.v1", profileId: "synthetic-s6", version: "1", definitionSha256: approved.definitionSha256, kind: "approve",
    supplierRef: "synthetic-supplier", approvalRef: "synthetic-approval-1", approvalSha256: H("d"), actorUserId: operator, reason: null, recordedAt: "2026-01-01T00:00:00.000Z",
  });
  const draft = await storePrintProfileV2(db, profile("2", false));
  const asset = sha("s6-synthetic-asset"), font = sha("s6-synthetic-font");
  const composition = async (profileVersion: string) => {
    const id = randomUUID(), version = randomUUID(), assetId = randomUUID(), scene = { pages: [{ zoneId: "zone-a", layers: [{ layerId: "t1", kind: "text", fontAssetId: "synthetic-font-1", fontFileSha256: font }] }] };
    const sceneSha = sha(JSON.stringify(scene) + id);
    await db.query("INSERT INTO vynvori_composition.compositions(id,owner_user_id,product_family,print_profile_id,print_profile_version,lifecycle_state,draft_scene,draft_scene_sha256,storefront_id) VALUES($1,$2,'tee','synthetic-s6',$3,'saved_owned','{}',$4,'vynvori')", [id, owner, profileVersion, H("b")]);
    await db.query("INSERT INTO vynvori_composition.assets(id,composition_id,kind,object_key,sha256,mime,byte_size,width_px,height_px,storefront_id) VALUES($1,$2,'customer_original',$3,$4,'image/png',100,10,10,'vynvori')", [assetId, id, `private/composition/v1/${randomUUID()}/${asset}`, asset]);
    await db.query("INSERT INTO vynvori_composition.composition_versions(id,composition_id,version_no,scene,scene_sha256,source_asset_sha256,source_font_sha256,print_profile_id,print_profile_version,preflight_state,preflight_issues) VALUES($1,$2,1,$3::jsonb,$4,ARRAY[$5]::text[],ARRAY[$6]::text[],'synthetic-s6',$7,'preview_only','[]')", [version, id, JSON.stringify(scene), sceneSha, asset, font, profileVersion]);
    return { id, version, sceneSha, assetId, profileVersion, definitionSha256: profileVersion === "1" ? approved.definitionSha256 : draft.definitionSha256 };
  };
  return { owner, reviewerA, reviewerB, operator, asset, font, approvedComposition: await composition("1"), draftComposition: await composition("2") };
}

type Composition = World["approvedComposition"];
let orderCounter = 0;

/** Renders (records) one proof and its paired master for a job, with a given preflight report hash. */
export async function renderPair(db: Query, world: World, comp: Composition, jobId: string, reportSha256: string) {
  const one = async (variant: "qa_proof" | "print_master") => {
    const artifact = pngBytes();
    return (await recordRenderManifest(db, {
      manifest: {
        schemaVersion: "print-manifest.v1", productionJobId: jobId, storefrontId: "vynvori", outputVariant: variant, compositionVersionId: comp.version, sceneSha256: comp.sceneSha,
        printProfileId: "synthetic-s6", printProfileVersion: comp.profileVersion, profileDefinitionSha256: comp.definitionSha256, preflightReportSha256: reportSha256,
        renderIdempotencyKey: sha(randomUUID()), engineVersion: ENGINE, lineage: { originalSha256s: [world.asset], derivativeSha256s: [] },
        artifact: { sha256: sha(artifact), format: "png", pxWidth: 8, pxHeight: 8, widthMm: 99.5, heightMm: 120.25, hasAlpha: true, colourProfile: "srgb", coveragePpm: 4321 },
        rasterLayers: [],
      } as never,
      artifactBytes: artifact.length, assetFacts: [{ sha256: world.asset, format: "png", widthPx: 10 }], warnings: [], hardErrors: [],
    })).manifestId;
  };
  const proof = await one("qa_proof"), master = await one("print_master");
  await linkProofToMaster(db, proof, master);
  return { proof, master };
}

/** A job taken through intake, preflight and render to awaiting_human_qa. */
export async function jobAwaitingQa(db: Query, world: World, comp: Composition = world.approvedComposition) {
  const job = randomUUID(), order = `order_s6_${++orderCounter}_${randomUUID().slice(0, 8)}`;
  await db.query("SELECT * FROM vynvori_production.intake_production_job($1,$2,'line_1',$3,'vynvori',$4,$5,$6,$7,'synthetic-s6',$8)",
    [job, order, world.owner, randomUUID(), comp.id, comp.version, comp.sceneSha, comp.profileVersion]);
  await startPreflight(db, job, "s6-assets-verified");
  const report = sha("report-" + job);
  const pair = await renderPair(db, world, comp, job, report);
  await recordPreflight(db, job, { outcome: "passed", reportSha256: report, proofManifestId: pair.proof, masterManifestId: pair.master, evidenceRef: null });
  return { job, order, report, ...pair, comp };
}

/** A paid, captured, unrefunded, undisputed payment state fetched just now (synthetic). */
export const paidState = (order: string, over: Partial<MedusaPaymentStateV1> = {}): MedusaPaymentStateV1 => ({
  medusaOrderId: order, currency: "usd", orderTotalMinor: 4200, authorizedMinor: 4200, capturedMinor: 4200, refundedMinor: 0,
  captures: [{ amountMinor: 4200, createdAt: "2026-01-01T00:00:00.000Z", medusaPaymentId: "pay_s6", medusaCaptureId: "cap_s6" }], refunds: [],
  orderCanceled: false, disputeStatus: "none", fetchedAt: new Date().toISOString(), ...over,
} as MedusaPaymentStateV1);

export const approvingRights: RightsDecisionPort = {
  async decide(request) {
    return { kind: "decided", value: { schemaVersion: "rights-decision.v1", subject: request.subject, storefrontId: request.storefrontId, use: "print", decision: "approved", policyVersion: "synthetic-policy-1", decidedAt: new Date().toISOString() } as never };
  },
};

type Loose<T> = { [K in keyof T]?: T[K] | undefined };
/** Test deps; a key passed as `undefined` is left out (an unset founder value or an absent port). */
export const releaseDeps = (over: Loose<ReleaseDeps> & { state?: (order: string) => MedusaPaymentStateV1 } = {}): ReleaseDeps => {
  const { state, ...rest } = over;
  const base: Record<string, unknown> = {
    payments: { async fetchPaymentState(order: string) { return { kind: "found" as const, value: (state ?? paidState)(order) }; } },
    rights: approvingRights, printReleaseEnabled: () => true, paymentMaxAgeSeconds: SYNTHETIC_PAYMENT_MAX_AGE_SECONDS,
    stepUpMaxAgeSeconds: SYNTHETIC_STEP_UP_MAX_AGE_SECONDS, signal: new AbortController().signal, ...rest,
  };
  for (const key of Object.keys(base)) if (base[key] === undefined) delete base[key];
  return base as ReleaseDeps;
};
