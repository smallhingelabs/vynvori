# ADR 0025 — storefront id tag on compositions and assets (phase 1)

2026-12-03. Status: **proposed**. Step: storefront-id tag, phase 1 (composition only). Root grants for this step, recorded by the coordinator on 2026-12-03: ADR-0025 (this document), composition migration journal number `0003`, advisory-lock key 3 (the existing composition lock, no new key), and one additive edit to `packages/contracts`. The architecture it serves was adopted by the founder on 2026-12-03 (satellite storefronts as brand config per deploy over one Medusa, one identity, one ledger and one print-QA queue; verdict in project file `strategy/satellite-storefronts-verdict.md`, item 3 and the "Data" paragraph of section 3).

## Context

Every storefront deploy now has a brand id (`BRAND`, `apps/web/src/brands/`, merged in #76; ids are `^[a-z][a-z0-9-]{1,30}$`, today `vynvori` and `memeskins`). All brands share one Neon composition store and one human print-QA queue. Without a tag, an operator looking at a composition or an uploaded asset cannot tell which brand it came from, and memeskins must not take orders before that is visible.

This ADR covers only the creative-work rows that live in the composition journal. Quotes, orders, QA items, the ledger, and the Medusa sales-channel binding are separate later steps (see "Out of scope").

## Decision

1. **A nullable `storefront_id text` column on `vynvori_composition.compositions` and on `vynvori_composition.assets`** (migration `0003_storefront_tag.sql`, composition journal). Each has a CHECK for the brand-id shape `^[a-z][a-z0-9-]{1,30}$`. `NULL` means *untagged*.
2. **"Projects" means compositions.** The satellite verdict says "projects"; no separate projects table exists in this repository. A composition is the creative project (mutable working draft, with its frozen `composition_versions`). `composition_versions` is not tagged: a version always belongs to exactly one composition, so its brand is one join away and a second copy could only disagree.
3. **No default, no backfill.** Existing rows stay `NULL`. A guessed backfill would write an unverifiable QA fact (and `assets` is immutable by trigger anyway); a column default would silently stamp the wrong brand on any writer that forgot the tag. The honest value for a row nobody tagged is `NULL`.
4. **The tag is information, not access.** Every ownership and guest-capability predicate is unchanged and none reads the column (tests prove a stranger with the same tag gains nothing and an owner with a different tag loses nothing). It is a QA visibility label, not tenant isolation. Isolation between brands, if ever needed, is a separate decision.
5. **A composition's tag never changes.** A `BEFORE UPDATE OF storefront_id` trigger rejects any change, including clearing it and tagging a previously untagged row later. Saving a draft, freezing, and adopting a claimed guest draft never write the column, so a user who claims a guest draft keeps the brand it was created under.
6. **An asset carries exactly its composition's tag.** `insertAsset` copies the tag from the composition inside the same `INSERT ... SELECT` statement (a caller cannot supply one), and a `BEFORE INSERT` trigger on `assets` re-verifies the equality as defence in depth. Because assets and the composition tag are both immutable, insert time is the only moment the two could disagree. The trigger reads the composition row without locking it, so the C3b lock order (composition advisory lock, then composition row, then asset locks) is unchanged and no new lock is taken.
7. **Where the value comes from.** The store accepts an optional `storefrontId` on `createGuest` and `createOwned`; a value outside the brand-id shape throws `RangeError` before any write. Whether an id names a *registered* brand is the caller's job: the registry lives in `apps/web`, and `packages/db` must not import it. Wiring `activeBrand().id` into the commerce service and routes is the next step (see below), not this one.
8. **Contracts (additive, optional).** `CompositionRecord.storefrontId?` and `AssetRecord.storefrontId?` (`string | null`), `storefrontId?` on the `createGuest` and `createOwned` inputs, and `insertAsset`'s asset input now omits `storefrontId`. Optional so every existing implementer and test fake stays valid; the PostgreSQL store always returns the field.
9. **Lock key.** Migrations still serialize on `pg_advisory_xact_lock(742110, 3)`. No new key was needed.
10. **No Medusa database write.** Nothing in this step touches the Medusa database or `apps/medusa`.

## Migration and rollback

`0003_storefront_tag.sql` is additive: two `ALTER TABLE ... ADD COLUMN ... NULL`, two functions, two triggers. It alters no existing column, constraint, trigger or index, grants nothing and seeds nothing. Adding a nullable column rewrites no rows and fires no row triggers, so it works on the immutable `assets` table. The SQL hash is pinned in `plan.json`.

`rollback/0003_storefront_tag.down.sql` (manual, never run by a runner; take a verified `pg_dump` first):

- Refuses unless `0003` is applied, and refuses while a later migration is applied.
- The tag cannot be rebuilt once dropped. While any row has a non-NULL `storefront_id` it refuses unless the operator states, in the same session, that the tags were exported: `SET vynvori.confirm_storefront_tag_drop = 'exported';`. Only the exact word counts, and the setting is per session. (Clearing tags first is impossible by design: assets are immutable and a composition's tag never changes.)
- Drops the two triggers, two functions and two columns, then deletes its journal row. No row is deleted or altered; with untagged data it needs no confirmation and every composition and asset survives.
- `0003` re-applies afterwards. Re-applied columns start `NULL`; the exported values are the operator's record.

`0002`'s rollback gained one guard: it now refuses while a later migration is applied (the same guard `0001`'s rollback already has), so the three scripts must run in order 0003, 0002, 0001. Its other behaviour is unchanged.

Chain tested: up, 0003 down, 0002 down, 0001 down, up (3 migrations applied).

## Consequences

- QA and operators can read which brand a composition and its assets came from. Rows written before the tag, and rows from a writer that did not pass one, show as untagged.
- Until a follow-up wires the brand id into the commerce service, **nothing in the repository sets the tag**: the service calls `createGuest`/`createOwned` without it, so new rows are `NULL`. That is intended for this step and must be closed before memeskins takes orders (the follow-up below). A later migration can make the column `NOT NULL` once every writer supplies it and the founder has decided how legacy `NULL` rows are treated.
- No index on `storefront_id`: nothing reads by tag yet. The QA-queue reader step adds one with its query.
- Two small behaviour changes in migrations 0001/0002 tooling: the plan has three entries, and `0002`'s manual rollback is order-guarded. Existing tests were updated for both.

## Out of scope (later steps)

- Passing `activeBrand().id` from the web app through `packages/commerce` (service, HTTP routes) into the store. It needs files outside this step's list (`packages/commerce/src/**`, `apps/web`).
- Tagging quotes (ledger journal), orders and QA items, and binding the server-signed composition quote to a storefront and Medusa sales channel (verdict section 2, section 3 "Data").
- A QA-queue view that shows the tag.
- Any per-brand isolation or order cap.

## Security review notes

- No new access path: no query gained a filter or a join on the tag; the access predicate text is unchanged.
- No new input from the client: the store tag is set by server-side code only; the asset tag is derived in SQL from the composition.
- Injection: the value is a bound parameter and shape-checked in JavaScript and in SQL.
- Information exposure: the tag is a brand id, not a secret or personal data. It is returned in `CompositionRecord` and `AssetRecord`, which are internal port types; nothing in this step adds it to an HTTP response.
- Locks: no new advisory lock, no row lock; the asset-insert trigger takes none.
- Flags: no `VYNVORI_*` flag is read or changed.

## Evidence

Run locally against a throwaway PostgreSQL 16 (feedback only; **database results count only from the CI `db-integration` job**, so they are NOT_RUN for the gate until CI shows them): `composition.test.ts`, `composition-0002-ddl.test.ts` (25 subtests including the new 0003 cases), `composition-0002-concurrency.test.ts` and `packages/commerce/tests/composition*.test.ts` (320 tests, 0 failed).

## Addendum 2026-12-03 — phase 2: the brand id is wired through the composition service (no migration)

Stacked on phase 1 (PR #85). No migration, no new lock key, no contract change beyond what phase 1 already added.

- **Where the id enters.** `CompositionConfig` (the typed service configuration in `packages/commerce/src/composition.ts`) gains an optional `storefrontId?: string | null`. The composition root, `apps/web/src/server/composition-runtime.ts`, supplies `activeBrand().id` through `serviceConfigFor(env, uploadsEnabled, storefrontId = activeBrand().id)`. This keeps the registry in `apps/web` (`packages/commerce` and `packages/db` still never import it) and leaves `packages/db/src/composition-store.ts` untouched.
- **What the service does with it.** `createGuest` and `createOwned` pass it to the store as `storefrontId`; assets inherit it from their composition in SQL exactly as phase 1 decided. Reads, saves, freezes, claims and every access predicate are unchanged. The tag stays information, not an access boundary.
- **Fail closed on shape.** The service validates the id (brand-id shape) when it is constructed and throws `RangeError`, so a mis-wired deploy fails at start-up (the route answers `COMPOSITION_UNAVAILABLE`) instead of half-working. A brand id that is not registered cannot reach it: `activeBrand()` resolves `BRAND` against the registry and throws on an unknown value.
- **Absent means untagged.** A service built without `storefrontId` (test fakes, a future caller) still writes `NULL`, which is the phase 1 default; the deployed composition root always supplies one. The column stays nullable and no backfill is made: rows created before this change stay `NULL`.
- **Not covered here.** Quotes, orders, QA items, the ledger and the Medusa sales-channel binding are still later steps (see "Out of scope" above). `NOT NULL` on the column remains a later founder decision.
