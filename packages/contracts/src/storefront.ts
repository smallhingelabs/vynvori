/**
 * Brand (storefront) id of a deploy: the `BRAND` value read server-side in `apps/web/src/brands` (ADR-0025, M4 plan D6,
 * reconciliation C-08). Same shape as the composition-journal CHECK. The value always comes from the deploy, never from a
 * request. It scopes M4 quotes, orders, jobs and entitlements and is part of every quote hash. `support-internal.ts` keeps
 * its own copy of the pattern (M8a SA1 merged first); both must stay equal (a contracts test pins that).
 */
import { z } from "zod";

export const STOREFRONT_ID_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;
export const StorefrontIdSchema = z.string().regex(STOREFRONT_ID_PATTERN).brand<"StorefrontId">();
export type StorefrontId = z.infer<typeof StorefrontIdSchema>;
