-- Module baseline (version 1): investments.
-- generated from migrations 0001-0047; do not edit; new changes go in a new numbered file.

CREATE TABLE investment_accounts (
    account_id INTEGER PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('brokerage', 'retirement', 'metals_vault', 'hsa')),
    retirement_type TEXT CHECK (
        retirement_type IS NULL OR retirement_type IN (
            '401k', '403b', '457b', 'roth_401k', 'traditional_ira', 'roth_ira',
            'sep_ira', 'simple_ira', 'hsa'
        )
    ),
    tax_treatment TEXT NOT NULL DEFAULT 'taxable' CHECK (
        tax_treatment IN ('taxable', 'tax_deferred', 'tax_free')
    ),
    institution TEXT,
    cost_basis_method TEXT NOT NULL DEFAULT 'fifo' CHECK (
        cost_basis_method IN ('fifo', 'specific', 'average')
    ),
    CHECK (kind != 'retirement' OR retirement_type IS NOT NULL)
);

CREATE TABLE lots (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts (id),
    commodity_id INTEGER NOT NULL REFERENCES commodities (id),
    open_split_id INTEGER NOT NULL REFERENCES splits (id) ON DELETE CASCADE,
    open_date TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    cost_cents INTEGER NOT NULL CHECK (cost_cents >= 0)
);

CREATE TABLE lot_assignments (
    id INTEGER PRIMARY KEY,
    lot_id INTEGER NOT NULL REFERENCES lots (id) ON DELETE CASCADE,
    close_split_id INTEGER NOT NULL REFERENCES splits (id) ON DELETE CASCADE,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    cost_cents INTEGER NOT NULL,
    proceeds_cents INTEGER NOT NULL,
    term TEXT NOT NULL CHECK (term IN ('short', 'long'))
);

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

CREATE TABLE retirement_contributions (
    id INTEGER PRIMARY KEY,
    transaction_id INTEGER NOT NULL REFERENCES transactions (id) ON DELETE CASCADE,
    -- The placeholder retirement/HSA account, not its Cash child.
    account_id INTEGER NOT NULL REFERENCES investment_accounts (account_id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('employee_deferral', 'personal', 'employer', 'rollover_in')),
    tax_year INTEGER NOT NULL CHECK (tax_year BETWEEN 2000 AND 2100),
    UNIQUE (transaction_id, account_id)
);

CREATE TABLE retirement_distributions (
    id INTEGER PRIMARY KEY,
    transaction_id INTEGER NOT NULL REFERENCES transactions (id) ON DELETE CASCADE,
    -- The placeholder retirement/HSA account, not its Cash child.
    account_id INTEGER NOT NULL REFERENCES investment_accounts (account_id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('qualified', 'early', 'rollover', 'rmd')),
    tax_year INTEGER NOT NULL CHECK (tax_year BETWEEN 2000 AND 2100),
    UNIQUE (transaction_id, account_id)
);

CREATE TABLE "metal_products" (
    commodity_id INTEGER PRIMARY KEY REFERENCES commodities (id) ON DELETE CASCADE,
    metal TEXT NOT NULL CHECK (metal IN ('gold', 'silver', 'platinum', 'palladium')),
    form TEXT NOT NULL CHECK (form IN ('coin', 'bar', 'round', 'other')),
    fineness_ppm INTEGER NOT NULL CHECK (fineness_ppm BETWEEN 1 AND 1000000),
    weight_unit TEXT NOT NULL CHECK (weight_unit IN ('troy_oz', 'gram')),
    fine_weight INTEGER NOT NULL CHECK (fine_weight > 0),
    gross_weight INTEGER CHECK (gross_weight IS NULL OR gross_weight >= fine_weight),
    value_by TEXT NOT NULL DEFAULT 'melt' CHECK (value_by IN ('melt', 'price', 'premium')),
    series TEXT CHECK (series IS NULL OR length(series) BETWEEN 1 AND 100),
    mint TEXT CHECK (mint IS NULL OR length(mint) BETWEEN 1 AND 100),
    country TEXT CHECK (country IS NULL OR length(country) BETWEEN 1 AND 100),
    year INTEGER CHECK (year IS NULL OR year BETWEEN 1000 AND 9999),
    premium_kind TEXT CHECK (premium_kind IS NULL OR premium_kind IN ('per_piece', 'percent')),
    premium_amount INTEGER CHECK (
        premium_amount IS NULL
        OR (premium_kind = 'per_piece' AND premium_amount BETWEEN -100000000 AND 100000000)
        OR (premium_kind = 'percent' AND premium_amount BETWEEN -10000 AND 100000)
    ),
    price_url TEXT CHECK (
        price_url IS NULL OR (length(price_url) BETWEEN 9 AND 500 AND price_url LIKE 'https://%')
    ),
    -- Kind and amount come together, and valuing by premium needs both.
    CHECK ((premium_kind IS NULL) = (premium_amount IS NULL)),
    CHECK (value_by <> 'premium' OR premium_kind IS NOT NULL)
);

CREATE INDEX idx_lots_account_id ON lots (account_id);

CREATE INDEX idx_lots_commodity_id ON lots (commodity_id);

CREATE INDEX idx_lots_open_split_id ON lots (open_split_id);

CREATE INDEX idx_lot_assignments_lot_id ON lot_assignments (lot_id);

CREATE INDEX idx_lot_assignments_close_split_id ON lot_assignments (close_split_id);

CREATE INDEX idx_retirement_contributions_account_year ON retirement_contributions (account_id, tax_year);

CREATE INDEX idx_retirement_contributions_tax_year ON retirement_contributions (tax_year);

CREATE INDEX idx_retirement_distributions_account_year ON retirement_distributions (account_id, tax_year);

CREATE INDEX idx_retirement_distributions_tax_year ON retirement_distributions (tax_year);

CREATE INDEX idx_metal_products_metal ON metal_products (metal);

INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (1, 2025, 'elective_deferral', 2350000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (2, 2025, 'elective_catch_up_50', 750000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (3, 2025, 'elective_catch_up_60_63', 1125000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (4, 2025, 'deferral_457b', 2350000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (5, 2025, 'simple_deferral', 1650000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (6, 2025, 'simple_catch_up_50', 350000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (7, 2025, 'simple_catch_up_60_63', 525000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (8, 2025, 'ira', 700000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (9, 2025, 'ira_catch_up_50', 100000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (10, 2025, 'hsa_self', 430000, 'https://www.irs.gov/pub/irs-drop/rp-24-25.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (11, 2025, 'hsa_family', 855000, 'https://www.irs.gov/pub/irs-drop/rp-24-25.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (12, 2025, 'hsa_catch_up_55', 100000, 'https://www.irs.gov/publications/p969', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (13, 2025, 'annual_additions', 7000000, 'https://www.irs.gov/pub/irs-drop/n-24-80.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (14, 2026, 'elective_deferral', 2450000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (15, 2026, 'elective_catch_up_50', 800000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (16, 2026, 'elective_catch_up_60_63', 1125000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (17, 2026, 'deferral_457b', 2450000, 'https://www.irs.gov/retirement-plans/cola-increases-for-dollar-limitations-on-benefits-and-contributions', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (18, 2026, 'simple_deferral', 1700000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (19, 2026, 'simple_catch_up_50', 400000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (20, 2026, 'simple_catch_up_60_63', 525000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (21, 2026, 'ira', 750000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (22, 2026, 'ira_catch_up_50', 110000, 'https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (23, 2026, 'hsa_self', 440000, 'https://www.irs.gov/pub/irs-drop/rp-25-19.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (24, 2026, 'hsa_family', 875000, 'https://www.irs.gov/pub/irs-drop/rp-25-19.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (25, 2026, 'hsa_catch_up_55', 100000, 'https://www.irs.gov/pub/irs-dft/p969--dft.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (26, 2026, 'annual_additions', 7200000, 'https://www.irs.gov/retirement-plans/cola-increases-for-dollar-limitations-on-benefits-and-contributions', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (27, 2027, 'elective_deferral', 2550000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (28, 2027, 'elective_catch_up_50', 850000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (29, 2027, 'elective_catch_up_60_63', 1175000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (30, 2027, 'deferral_457b', 2550000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (31, 2027, 'simple_deferral', 1750000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (32, 2027, 'simple_catch_up_50', 400000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (33, 2027, 'simple_catch_up_60_63', 525000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (34, 2027, 'ira', 750000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (35, 2027, 'ira_catch_up_50', 110000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (36, 2027, 'hsa_self', 450000, 'https://www.irs.gov/pub/irs-drop/rp-26-24.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (37, 2027, 'hsa_family', 900000, 'https://www.irs.gov/pub/irs-drop/rp-26-24.pdf', 0);
INSERT INTO "contribution_limits" ("id", "tax_year", "limit_kind", "amount_cents", "source_url", "edited") VALUES (38, 2027, 'annual_additions', 7500000, 'https://www.irs.gov/pub/irs-drop/n-26-66.pdf', 0);
