-- Investments module migration 3 — seed the 2027 HSA catch-up contribution limit.
-- The age-55 catch-up is set by statute (26 U.S.C. 223(b)(3)) and is not indexed for inflation:
-- $1,000. Source: https://www.irs.gov/publications/p969
-- DO NOTHING keeps a 2027 row the user already added (see 0037_retirement.sql).
INSERT INTO contribution_limits (tax_year, limit_kind, amount_cents, source_url, edited)
VALUES (2027, 'hsa_catch_up_55', 100000, 'https://www.irs.gov/publications/p969', 0)
ON CONFLICT (tax_year, limit_kind) DO NOTHING;
