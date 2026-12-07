/**
 * M8a SA11: synthetic fixtures for the customer support screens, in the shape the SA10a routes answer. Every value is made up for tests and the fixture browser
 * run: no customer, order, brand legal entity, amount or time commitment exists in any of it. Imported by apps/web/tests/support-ui.test.ts and
 * scripts/browser-support.mjs only, never by a route or a screen.
 */
import type { CaseItem, NoticeItem } from "./support-model";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const message = (text: string) => text;

export const FIXTURE_CASES: readonly CaseItem[] = Object.freeze([
  { caseId: id(1), kind: "quality_issue", state: "open", publicMessage: message("We received your report and a person will look at it."), storefrontId: "vynvori", createdAt: "2026-12-05T09:30:11.000Z" },
  { caseId: id(2), kind: "financial_reconciliation", state: "under_review", publicMessage: message("A person is checking this result. Nothing is retried automatically."), storefrontId: "vynvori", createdAt: "2026-12-04T16:02:45.000Z" },
  { caseId: id(3), kind: "partial_bundle", state: "remedy_pending", publicMessage: message("A next step has been chosen and is in progress."), storefrontId: "vynvori", createdAt: "2026-12-03T08:00:00.000Z" },
  { caseId: id(4), kind: "lost_capability", state: "resolved", publicMessage: message("This case is closed."), storefrontId: "vynvori", createdAt: "2026-12-01T12:15:00.000Z" },
]);

export const FIXTURE_NOTICES: readonly NoticeItem[] = Object.freeze([
  { noticeId: id(11), caseId: id(2), templateKey: "case_under_review", storefrontId: "vynvori", createdAt: "2026-12-04T16:05:00.000Z",
    rendered: { title: "Your case is being reviewed", body: "A person is looking at your case.", brandName: "Vynvori", legalEntityLine: null, text: "Your case is being reviewed. A person is looking at your case." } },
  { noticeId: id(12), caseId: id(4), templateKey: "case_resolved", storefrontId: "vynvori", createdAt: "2026-12-02T10:00:00.000Z", rendered: null },
]);

export const FIXTURE_IDS = Object.freeze({ open: id(1), review: id(2), pending: id(3), resolved: id(4), unknown: id(99) });

/** The route's answers, as JSON the way a response carries them. */
export const casesAnswer = (items: readonly CaseItem[] = FIXTURE_CASES, next: string | null = null) => ({ cases: items, next });
export const noticesAnswer = (items: readonly NoticeItem[] = FIXTURE_NOTICES, next: string | null = null) => ({ notices: items, next });
export const caseAnswer = (item: CaseItem) => ({ case: item });
export const errorAnswer = (code: string) => ({ error: { code, message: "server detail that a screen never shows" } });
