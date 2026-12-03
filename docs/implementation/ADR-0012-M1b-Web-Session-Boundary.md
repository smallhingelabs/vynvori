# ADR 0012 — web authentication boundary

> Addendum 2026-12-03 at the end: per-domain sign-in rules for satellite storefronts (docs only).

2026-10-19. Local implementation; production features default OFF. No staging project, credentials, database role/grants, registration, domain or deployment changed.

## Decision

Reuse the audited LuckyLittleDevil server-side OAuth pattern with full-page navigation and VYNVORI-owned durable state. The web application imports the existing commerce/creative workspaces through server-only entrypoints. It issues only an opaque session secret to the browser, in a host-only Secure/HttpOnly/Lax cookie. Central tokens and PKCE verifiers remain encrypted server-side. The callback uses browser-bound state and atomically consumed transactions, not cookie clearing alone, for replay prevention.

`authHttpHandlers` is the shared Request/Response boundary used by eight thin Node Next route wrappers. POST operations require exact origin, a matching random double-submit CSRF token and cookie, and same-origin Fetch Metadata when supplied. The CSRF cookie is host-only Secure/HttpOnly/Strict; the token is delivered by an uncached same-origin JSON response. Bodies are bounded to 2 KiB with a three-second read deadline, methods/paths are fixed, caller identity/grant fields are rejected and duplicate credential cookies fail closed. Callback GET permits the required cross-site OAuth navigation but validates exact host/path, unique query fields and persisted state/browser binding. All callback outcomes clear the temporary browser cookie; no upstream error description is reflected.

The authenticated status response contains only a boolean. Internal user/customer mappings, central credentials and session identifiers are omitted. Responses are no-store and no-referrer. Expired local access credentials yield a renewal-required response without discarding the still-valid opaque app cookie. The client makes one explicit CSRF-protected renewal request and does not automatically retry a failed/uncertain rotation. Logout clears the browser cookie only after durable local revocation and reports central revocation separately; it does not claim global Portal logout.

## Staging enrollment and configuration

The existing public defaults remain false. The server can enroll only central identity, only for an explicit staging deployment on a Vercel preview, at the approved `https://staging.vynvori.com` origin and with an operator-pinned isolated project ID matching the actual platform project ID. Production and ordinary/unpinned previews reject activation. Every financial/provider feature retains its existing closed guard. A matching project ID is an operator configuration check, not independent proof of project isolation; actual platform/domain provenance remains a staging review gate.

Enabled identity settings pin the approved central issuer `https://dev.portal.raum.au`, API `/mana`, audience `urn:vynvori:staging` and callback `/auth/tcm/callback`. The native client ID, client secret, encryption keyring and pooled creative database input must be supplied privately after separate operational approval. The creative connection requires the proposed dedicated `vynvori_identity_runtime_scoped` role, exact staging database/pinned pooled Neon host and verified TLS; it cannot silently reuse the earlier M2 probe or owner role. No new role or credential has been created. Disabled runtime requires none of these values and constructs no database pool.

The runtime validates configuration at startup when explicitly enrolled, memoizes only immutable configuration/pool/service composition, and never caches authorization results. Each protected operation still checks current central state. Deployment/restart is required to change its configuration. The account view preserves the existing unavailable presentation by default, and uses the existing Archivo/button/layout styles when enrolled. Commerce operations are still unavailable until the separate private Medusa transport is wired.

## Local verification and limits

HTTP/config/unit checks: 78 PASS, including disabled endpoints, origin/CSRF denial, duplicate cookies/query fields, bounded bodies, secure cookie attributes, callback replay, cancellation sanitization, renewal, truthful logout and staging-only flag/config guards. An actual disposable PostgreSQL 16.12 run passes 20 scenarios (21 Node entries), including Request/Response login→cookie→callback→expiry→renewal→logout over real durable state. This is handler-level integration with synthetic authority responses, not deployed browser SSO.

The optimized Next production build passes. Browser checks against the built application verify all eight auth endpoints return disabled/no-store by default, account appearance at desktop/mobile widths, no page errors/external requests and no session cookie issuance. Private identity setting markers are absent from client JavaScript. Active account UI and actual central/Medusa staging browser acceptance remain NOT_RUN.

The local build helper now recognizes only its expected disposable `.next` targets, regenerates a dangling expected junction, and places dependency resolution beside the disposable build directory so ESM externals such as pg resolve without a dependency install. It never recursively deletes source or dependency trees. The test server's prior ephemeral port was confirmed closed after browser testing.

## API and rollback

GET `/api/auth/csrf`, GET `/api/auth/session`, POST `/api/auth/tcm/start`, GET `/auth/tcm/callback`, POST `/api/auth/tcm/refresh`, POST `/api/auth/logout`, POST `/api/auth/commerce`, POST `/api/auth/guest/claim`. Errors use sanitized codes/messages/retryability/correlation IDs. No custom external event is added.

Rollback disables the identity flag and restores prior application/configuration while retaining durable sessions, transactions and mapping/revocation journals for reconciliation. It must not drop identity tables, remove encryption keys still required for pending revocations, reset uncertain operations or fall back to email/legacy token validation. Live migration/backup/grants, private transport, pending-revoke reconciliation, CI/security review and staging execution remain open.

## Addendum 2026-12-03 — per-domain sign-in for satellite storefronts (docs only, nothing implemented)

This addendum is the "ADR-0012 amendment" the founder approved on 2026-12-03 for every new domain (registry decisions log, 2026-12-03 row, item 7; project file `strategy/satellite-storefronts-verdict.md`, topic 3). It sets the **rules and the procedure**. It changes no code, flag, configuration, registration, credential, database, domain or deployment. Every `VYNVORI_*` flag keeps its default. Nothing here registers a domain with TCM; that is the founder's work (section "What the founder registers per domain"). No ADR number is used: this is an addendum to ADR-0012, as ADR-0021 carries its step addenda. Statements below about what the code does today were read from `main` at `b3239f8`; nothing was run.

### Where the code is pinned to one domain today

| What | Where | Value today |
|---|---|---|
| App origin, issuer, audience, callback | `apps/web/src/server/identity-settings.ts` | literals: `https://staging.vynvori.com`, `https://dev.portal.raum.au`, `urn:vynvori:staging`, `…/auth/tcm/callback` |
| Enrollment canary | `packages/shared/src/server.ts` (`identityCanary`) | `M1B_APP_ORIGIN` must equal `https://staging.vynvori.com`, Vercel preview, pinned isolated project id |
| Exact-origin and CSRF check | `packages/commerce/src/auth-http.ts` (`guard`) | request origin, `Origin` header and callback host must equal the one configured `appOrigin` |
| Redirect URI and state | `packages/commerce/src/login-transactions.ts` | callback is `appOrigin + "/auth/tcm/callback"`; the stored transaction carries it and `consume` refuses a different one |
| Cookies | `auth-http.ts` (`authCookies`) | `__Host-vynvori_session`, `__Host-vynvori_login`, `__Host-vynvori_csrf`: Secure, Path `/`, no `Domain`, therefore host-only |
| Session and credential binding | `auth-sessions.ts`, `identity` tables | session rows carry `authority_client_id` and `deployment`; sealed credentials bind deployment, issuer and client id; the verified identity must match client id and audience |
| User key | `vynvori_identity.profiles` | `UNIQUE (issuer, subject)`, no brand column |

So a second domain cannot sign in today, by design: every origin check fails closed against the single staging origin.

### Decisions

1. **Identity does not change.** The global user key stays the verified `issuer + subject`. All brands use the same issuer and one `profiles` row per person. A person who signs in on a second brand lands on the same profile, the same credit wallet and the same Medusa customer mapping (`commerce_mappings` is keyed by user and Medusa project, not by brand). Email is never used to find, link or merge an account, on any brand, ever. Two different TCM accounts are two VYNVORI accounts.
2. **One deploy serves one origin.** Each deploy has exactly one `appOrigin`, taken from the in-repo brand and enrollment table, never from the request. The `Host`, `X-Forwarded-Host` and `Origin` headers are checked against it and never used to choose it (consistent with the verdict: the brand is chosen by `BRAND` at build time). No wildcard, suffix, subdomain or "any registered origin" match is allowed anywhere in the auth path.
3. **One enrollment table in code, and the environment can only select from it.** Adding a domain is a code change that appends one row (brand id, deployment, exact origin, audience) to a typed table. A deployment's `M1B_APP_ORIGIN` and `BRAND` must agree with a row, or startup fails closed. An operator cannot introduce a new origin through environment variables alone. This is the mechanism that makes "each new domain needs an ADR-0012 amendment" real: the row and the register below are added in the same PR, and the founder merges it.
4. **One TCM OAuth client per brand and deployment, not one client with many redirects.** Each client has its own client id (`tcm_` plus 32 hex), its own server secret, its own single pinned audience and exactly one registered redirect URI, `<origin>/auth/tcm/callback`. Reasons: the central source already pins one audience per dedicated strict client and exact redirect matching (audit and ADR-0009); a secret leak on one brand can be revoked without touching the others; per-client revocation and the `authority_client_id` cohort in the session rows already work this way. Proposed audience pattern for new clients is `urn:vynvori:<brand>:<deployment>`. The existing `urn:vynvori:staging` for VYNVORI staging is kept unchanged. The exact string for each new client is for the founder and TCM to confirm at registration; the repository does not guess it.
5. **A redirect URI is never shared, reused or retried.** No client lists more than one redirect. The "alternate redirect candidates on mismatch" behaviour of the legacy SDK (audit, SDK exchange row) is not used. The callback path stays `/auth/tcm/callback`.
6. **Cookies and sessions are per domain, with no cross-brand single sign-on in VYNVORI.** The three cookies stay `__Host-` prefixed and host-only; no brand may set a `Domain` attribute or a parent-domain cookie, which would also defeat the cookie-tossing protection of the `__Host-` prefix. A person signs in once per domain. Whether the second sign-in is silent depends on TCM's own central session; VYNVORI does not rely on it and does not pass a prompt value to make it so. A session minted for one client is not valid on another: today that fails closed through the credential vault binding and the client/audience match, but `lookup` checks only the issuer. The code step adds an explicit check of the row's `authority_client_id` and `deployment` so the failure is a clean `reauth_required` and not an incidental decrypt failure.
7. **State, CSRF and return paths stay exact and per origin.** The state transaction (single use, hashed, browser-bound, ten-minute limit) already stores its callback and refuses a callback that differs from the deploy's own, so a state minted for one brand cannot be consumed on another even though the tables are shared; the code step adds a test that proves it. The CSRF double-submit check and the exact-`Origin` check stay as they are. Return paths stay a closed server list (`/account`, `/studio`, `/customize` today); a brand may add paths only through a code change, and the redirect `Location` is always `appOrigin + path`. No full URL, `next` parameter or caller-supplied host is ever accepted, so there is no open redirect.
8. **Shared account, visible link.** The founder decided brands are visibly linked ("powered by VYNVORI") and share one wallet. Sign-in therefore reveals to each brand's customers that one account works on both. The TCM consent screen and each brand's account page must name the brand being signed into and the shared account (wording is a copy step, not decided here). Whether a "verified client" may skip the consent screen (the central source allows it) is **not** decided here; the default is that no satellite client skips consent.
9. **Per-brand data is not decided here.** Tagging projects, quotes, orders and QA items with a storefront id belongs to the separate storefront-id ADR (allocated in the registry, not yet merged when this was written). Sign-in only needs the profile to be brand-agnostic. One cross-over for the code step: a guest draft is claimed by a bearer capability, and once the storefront tag exists a claim must check that the draft belongs to the claiming deploy's brand.
10. **Production stays closed.** Today's issuer is the `dev.portal.raum.au` development authority and the audience is a staging one. No production issuer, production audience or production origin exists in the repository, and none is invented here. The enrollment canary (isolated Vercel preview project, pinned project id) stays the only way to enable identity until a separate decision opens production.

### Gates before any second domain signs anyone in

| # | Gate | Who | Status |
|---|---|---|---|
| G1 | TCM confirms in writing that the central `sub` for one person is the same across different OAuth clients (not pairwise per client). If it is pairwise, "same account on every brand" does not work and this addendum must be revisited. The audit saw `sub` as the user's ObjectId but did not test it across clients. | founder with TCM | open |
| G2 | A dedicated central client per domain exists with the exact redirect, scopes `profile email`, one audience, and consent not skipped | founder at TCM | open for every new domain |
| G3 | A separate isolated hosting project per brand deploy (own project id for the enrollment canary, own secrets, own domain) | founder | open, cloud work |
| G4 | The code step below is merged and its CI is green | coordinator, founder merges | open |
| G5 | Brand-level launch gates unrelated to sign-in (payments, rights, shipping, indexing) are untouched and stay closed | founder | unchanged |

### What the founder registers per domain

For each new brand deploy, none of which a thread may do:

1. The exact HTTPS origin (for example the production domain or a staging host of the brand) and its isolated hosting project.
2. At TCM: a new interactive OAuth client named for the brand, its single redirect `<origin>/auth/tcm/callback`, scopes `profile email`, PKCE S256 required, and one audience string (confirm the pattern in decision 4). Ask TCM for G1 in the same conversation.
3. The client id and secret go only into that deploy's private secret store, as `M1B_CENTRAL_CLIENT_ID` and `M1B_CENTRAL_CLIENT_SECRET` (existing key names, different values per deploy). Never in the repository or in a thread.
4. Tell the coordinator the origin and audience so the register row below is added in the code PR. The row is the record that the domain was approved.

### Per-domain register

| Brand | Deployment | Exact origin | Audience | TCM client | Status |
|---|---|---|---|---|---|
| vynvori | staging | `https://staging.vynvori.com` | `urn:vynvori:staging` | existing, unchanged | enrolled in code; live activation still gated by the original M1b staging gates |
| memeskins | none | none (the domain is owned; nothing is deployed and the brand's `seo.origin` is null) | none | none | **not registered**; adding it needs gates G1 to G4 |

### Later code step (not implemented here)

Name: **M1b-SAT-1, per-brand sign-in enrollment.** It needs its own plan entry and the founder's explicit go, and it needs no ADR number and, as far as read, **no migration** (session rows already store client id and deployment). File scope:

- `apps/web/src/server/identity-settings.ts`: replace the literals with the typed enrollment table of decision 3, keyed by `BRAND` and deployment; startup fails closed on any mismatch.
- `packages/shared/src/server.ts` and `packages/shared/tests/config.test.ts`: generalize `identityCanary` from the single origin literal to "the origin of the table row for this brand and deployment".
- `packages/commerce/src/auth-sessions.ts`: the explicit client and deployment check in `lookup` (decision 6).
- `packages/commerce/src/login-transactions.ts` and `auth-http.ts`: no behaviour change expected; tests only, unless a test finds a gap.
- Tests: `apps/web/tests/identity-settings.test.ts`, `packages/commerce/tests/auth-http.test.ts`, and the auth-state suite for the cross-brand cases below.
- Docs: the register row for the first new domain, in this ADR.

Not in scope and not touched: `.env.example` (the existing `M1B_*` and `BRAND` keys are enough), `packages/contracts`, workflows, `security/**`, dependencies, any migration journal, and the acceptance matrix.

Required tests: an unknown brand or origin fails startup; a brand whose origin differs from its table row fails startup; a state minted for brand A is refused on brand B; a session cookie value from brand A presented to brand B is `reauth_required`; an `Origin` from another brand is `FORBIDDEN`; the redirect URI sent to the authority is exactly the row's; no `Domain` attribute on any cookie; return paths outside the list are refused; the same `issuer + subject` yields one profile row from two brands; and an email that matches an existing profile never links to it. Anything needing a database counts only when the CI `db-integration` job runs it. This step touches the session boundary, so it is a **security-critical step and needs a security review** before the founder's merge.

### Rollback

This addendum is text only; reverting it changes nothing at runtime. For the later code step, rollback is the same as ADR-0012: switch the identity flag off and redeploy the previous build; retain sessions, transactions and revocation journals; never drop identity tables or discard keys needed for pending revocations. Removing a brand's sign-in means deleting its TCM client (the founder's action) and its table row; its sessions then end through the existing revocation reconciliation, and no profile, wallet or commerce mapping is deleted.

### Open questions for the founder

1. Confirm the audience pattern `urn:vynvori:<brand>:<deployment>` for new clients, or give another.
2. Ask TCM for G1 (is `sub` the same for one person across clients). The whole shared-account design depends on it.
3. Should any satellite client be allowed to skip the TCM consent screen? Recommended: no.
4. Which exact origins will memeskins use for its first preview deploy and for launch (a staging host, the apex, or `www`)? The code needs one exact origin per row, and `www` and the apex are different origins.
5. When VYNVORI itself becomes a satellite on its own public domain, it gets its own row and its own client by the same procedure.
