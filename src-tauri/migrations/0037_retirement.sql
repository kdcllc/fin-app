-- Migration 37 — retirement contribution limits and tags (goal investments-retirement, phase 3).
--
-- Adds an editable table of yearly IRS contribution limits (seeded) and two
-- tag tables that mark a ledger transaction as a contribution to, or a
-- distribution from, a retirement or HSA account for a tax year. Every change
-- is additive: three new tables and their indexes; no existing table changes.
--
-- No REAL columns. Money is integer cents.

-- ---------------------------------------------------------------------------
-- 6. contribution_limits — yearly contribution limits, seeded and editable
-- ---------------------------------------------------------------------------

-- The rows are the user's to edit. `edited = 1` marks a row the user changed
-- or added; `source_url` is where a seeded value was read.
CREATE TABLE contribution_limits (
    id INTEGER PRIMARY KEY,
    tax_year INTEGER NOT NULL CHECK (tax_year BETWEEN 2000 AND 2100),
    limit_kind TEXT NOT NULL CHECK (
        limit_kind IN (
            'elective_deferral', 'elective_catch_up_50', 'elective_catch_up_60_63',
            'deferral_457b', 'simple_deferral', 'simple_catch_up_50',
            'simple_catch_up_60_63', 'ira', 'ira_catch_up_50', 'hsa_self',
            'hsa_family', 'hsa_catch_up_55', 'annual_additions'
        )
    ),
    amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
    source_url TEXT,
    edited INTEGER NOT NULL DEFAULT 0 CHECK (edited IN (0, 1)),
    UNIQUE (tax_year, limit_kind)
);

INSERT INTO contribution_limits (tax_year, limit_kind, amount_cents, source_url, edited) VALUES
-- 2025: Notice 2024-80 (retirement rows), Rev. Proc. 2024-25 (HSA self/family), Publication 969 (HSA catch-up).
    (2025, 'elective_deferral', 2350000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0),
    (2025, 'elective_catch_up_50', 750000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0),
    (2025, 'elective_catch_up_60_63', 1125000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0),
    (2025, 'deferral_457b', 2350000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0),
    (2025, 'simple_deferral', 1650000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0),
    (2025, 'simple_catch_up_50', 350000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0),
    (2025, 'simple_catch_up_60_63', 525000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0),
    (2025, 'ira', 700000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0),
    (2025, 'ira_catch_up_50', 100000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0),
    (2025, 'hsa_self', 430000, 'https://www.irs.gov/pub/irs-drop/rp-24-25.pdf', 0),
    (2025, 'hsa_family', 855000, 'https://www.irs.gov/pub/irs-drop/rp-24-25.pdf', 0),
    (2025, 'hsa_catch_up_55', 100000, 'https://www.irs.gov/publications/p969', 0),
    (2025, 'annual_additions', 7000000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0),
-- 2026: IR-2025-111 (retirement rows), the IRS COLA table (415(c) and 457(b)), Rev. Proc. 2025-19 (HSA self/family),
-- Publication 969 early-release draft (HSA catch-up).
    (2026, 'elective_deferral', 2450000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0),
    (2026, 'elective_catch_up_50', 800000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0),
    (2026, 'elective_catch_up_60_63', 1125000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0),
    (2026, 'deferral_457b', 2450000, 'https://www.irs.gov/retirement-plans/cola-increases-for-dollar-limitations-on-benefits-and-contributions', 0),
    (2026, 'simple_deferral', 1700000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0),
    (2026, 'simple_catch_up_50', 400000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0),
    (2026, 'simple_catch_up_60_63', 525000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0),
    (2026, 'ira', 750000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0),
    (2026, 'ira_catch_up_50', 110000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0),
    (2026, 'hsa_self', 440000, 'https://www.irs.gov/pub/irs-drop/rp-25-19.pdf', 0),
    (2026, 'hsa_family', 875000, 'https://www.irs.gov/pub/irs-drop/rp-25-19.pdf', 0),
    (2026, 'hsa_catch_up_55', 100000, 'https://www.irs.gov/pub/irs-dft/p969--dft.pdf', 0),
    (2026, 'annual_additions', 7200000, 'https://www.irs.gov/retirement-plans/cola-increases-for-dollar-limitations-on-benefits-and-contributions', 0),
-- 2027: Notice 2026-66 (retirement rows), Rev. Proc. 2026-24 (HSA self/family).
-- hsa_catch_up_55 is not seeded for 2027: no 2027 IRS page read states it, so the user can add it.
    (2027, 'elective_deferral', 2550000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0),
    (2027, 'elective_catch_up_50', 850000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0),
    (2027, 'elective_catch_up_60_63', 1175000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0),
    (2027, 'deferral_457b', 2550000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0),
    (2027, 'simple_deferral', 1750000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0),
    (2027, 'simple_catch_up_50', 400000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0),
    (2027, 'simple_catch_up_60_63', 525000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0),
    (2027, 'ira', 750000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0),
    (2027, 'ira_catch_up_50', 110000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0),
    (2027, 'hsa_self', 450000, 'https://www.irs.gov/pub/irs-drop/rp-26-24.pdf', 0),
    (2027, 'hsa_family', 900000, 'https://www.irs.gov/pub/irs-drop/rp-26-24.pdf', 0),
    (2027, 'annual_additions', 7500000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0);

-- ---------------------------------------------------------------------------
-- 7. retirement_contributions — tags a transaction as a contribution
-- ---------------------------------------------------------------------------

-- There is no amount column: the amount is the net of the transaction's splits
-- on the account and its sub-accounts, so it can never disagree with the ledger.
CREATE TABLE retirement_contributions (
    id INTEGER PRIMARY KEY,
    transaction_id INTEGER NOT NULL REFERENCES transactions (id) ON DELETE CASCADE,
    -- The placeholder retirement/HSA account, not its Cash child.
    account_id INTEGER NOT NULL REFERENCES investment_accounts (account_id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('employee_deferral', 'personal', 'employer', 'rollover_in')),
    tax_year INTEGER NOT NULL CHECK (tax_year BETWEEN 2000 AND 2100),
    UNIQUE (transaction_id, account_id)
);

CREATE INDEX idx_retirement_contributions_account_year ON retirement_contributions (account_id, tax_year);
CREATE INDEX idx_retirement_contributions_tax_year ON retirement_contributions (tax_year);

-- ---------------------------------------------------------------------------
-- 8. retirement_distributions — tags a transaction as a distribution
-- ---------------------------------------------------------------------------

-- Same shape as retirement_contributions: no amount column; the amount is the
-- net of the transaction's splits on the account and its sub-accounts.
CREATE TABLE retirement_distributions (
    id INTEGER PRIMARY KEY,
    transaction_id INTEGER NOT NULL REFERENCES transactions (id) ON DELETE CASCADE,
    -- The placeholder retirement/HSA account, not its Cash child.
    account_id INTEGER NOT NULL REFERENCES investment_accounts (account_id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('qualified', 'early', 'rollover', 'rmd')),
    tax_year INTEGER NOT NULL CHECK (tax_year BETWEEN 2000 AND 2100),
    UNIQUE (transaction_id, account_id)
);

CREATE INDEX idx_retirement_distributions_account_year ON retirement_distributions (account_id, tax_year);
CREATE INDEX idx_retirement_distributions_tax_year ON retirement_distributions (tax_year);
