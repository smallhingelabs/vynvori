-- 0001_support_schema (ADR-0027, M8a SA1). Creates the empty support schema ONLY: no tables, no grants, no functions, no roles.
-- Tables arrive in later, separately reviewed migrations (0002+). Additive; reads and alters nothing in vynvori_identity,
-- vynvori_ledger or vynvori_composition. The runner requires vynvori_identity to exist because later tables reference profiles(id).
CREATE SCHEMA vynvori_support;
