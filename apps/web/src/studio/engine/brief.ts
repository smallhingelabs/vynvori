// Brief normalization (ADR-0026 D5 item 1; R05-A02 and R05-A03). Guide Me and Create Freely both produce ONE NormalizedBrief shape, and the
// same input always produces the same brief. Pure: no clock, no randomness. Brief text is data; it is only ever rendered as text.
import type { CreativeBriefDisplayV1 } from "@vynvori/contracts";
import { NormalizedBriefSchema, MOCK_STUDIO_SCHEMA_VERSION, type BriefInput, type NormalizedBrief } from "../types";

const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();
const list = (items: readonly string[]): string[] => items.map(collapse).filter(item => item.length > 0);

function summaryOf(input: BriefInput): string {
  if (input.entryMode === "guided") {
    const palette = list(input.palette);
    return collapse(`${input.aesthetic}: ${input.motif}${palette.length ? `, palette ${palette.join(" / ")}` : ""}, for ${input.niche}`);
  }
  return collapse(input.prompt).slice(0, 400);
}

const referenceCountOf = (input: BriefInput): number =>
  (input.entryMode === "guided" ? input.referenceMood : input.referenceNote) === null ? 0 : 1;

/** Normalize either entry to the one brief shape, at the given revision. The result is parsed with the strict schema. */
export function normalizeBrief(input: BriefInput, revision: number): NormalizedBrief {
  return NormalizedBriefSchema.parse({
    schemaVersion: MOCK_STUDIO_SCHEMA_VERSION, revision, entryMode: input.entryMode, summary: summaryOf(input),
    exactText: list(input.exactText), restrictions: list(input.restrictions), referenceCount: referenceCountOf(input), rightsAcknowledged: input.rightsAcknowledged,
  });
}

/** True when two briefs say the same thing, whatever their revision. An identical save changes nothing (no revision bump, no stale plan). */
export function sameBriefContent(a: NormalizedBrief, b: NormalizedBrief): boolean {
  const { revision: _a, ...left } = a, { revision: _b, ...right } = b;
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The public display projection of a brief (ST-01 to ST-04). */
export function briefDisplay(projectId: string, brief: NormalizedBrief): CreativeBriefDisplayV1 {
  return { briefId: `${projectId}-brief`, revision: brief.revision, entryMode: brief.entryMode, summary: brief.summary, exactText: [...brief.exactText], referenceCount: brief.referenceCount, rightsAcknowledged: brief.rightsAcknowledged };
}

/** The version id a plan or a recovery projection uses to name the brief the customer read. */
export const briefVersionId = (projectId: string, revision: number): string => `${projectId}-brief-r${revision}`;
