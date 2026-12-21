-- Migration 34 — investment schema (goal investments phase 1, task 01).
--
-- Lets a book hold securities, metal products, investment account details,
-- share quantities on splits, prices and tax lots. Every change is additive:
-- new tables plus two nullable columns added with ALTER TABLE ... ADD COLUMN,
-- so `accounts` and `splits` are not rebuilt and every existing row keeps
-- NULL in the new columns (a plain cash account has no commodity; a plain
-- split has no share quantity).
--
-- No REAL columns. Money is integer cents. Quantities are integers scaled by
-- the commodity's `quantity_scale` (default 1,000,000 = six decimal places of
-- shares or troy ounces), and prices are integers scaled by its `price_scale`
-- (default 1,000,000 units per currency unit).

-- ---------------------------------------------------------------------------
-- 1. commodities — securities and metal products a book can hold
-- ---------------------------------------------------------------------------

CREATE TABLE commodities (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (
        kind IN ('stock', 'etf', 'mutual_fund', 'bond', 'cash_equivalent', 'metal', 'other')
    ),
    symbol TEXT,
    name TEXT NOT NULL,
    exchange TEXT,
    cusip TEXT,
    -- Power of ten: 1, 10, 100, ... (stored quantity = real quantity * scale).
    quantity_scale INTEGER NOT NULL DEFAULT 1000000 CHECK (
        quantity_scale IN (
            1, 10, 100, 1000, 10000, 100000, 1000000, 10000000, 100000000,
            1000000000, 10000000000, 100000000000, 1000000000000
        )
    ),
    price_scale INTEGER NOT NULL DEFAULT 1000000 CHECK (price_scale > 0),
    quote_source TEXT NOT NULL DEFAULT 'none' CHECK (
        quote_source IN ('none', 'tiingo', 'alphavantage', 'goldprice', 'metalcharts')
    ),
    quote_symbol TEXT,
    collectible INTEGER NOT NULL DEFAULT 0 CHECK (collectible IN (0, 1)),
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX idx_commodities_kind_symbol
    ON commodities (kind, symbol) WHERE symbol IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Nullable links on the ledger (no rebuild; existing rows stay NULL)
-- ---------------------------------------------------------------------------

-- The commodity an account holds (one account per holding). NULL = cash/currency.
ALTER TABLE accounts ADD COLUMN commodity_id INTEGER DEFAULT NULL REFERENCES commodities (id);

-- Signed share/ounce quantity, scaled by the account commodity's quantity_scale.
-- NULL on every currency split.
ALTER TABLE splits ADD COLUMN quantity INTEGER DEFAULT NULL;

CREATE INDEX idx_accounts_commodity_id ON accounts (commodity_id);

-- ---------------------------------------------------------------------------
-- 3. investment_accounts — details for brokerage, retirement, vault and HSA accounts
-- ---------------------------------------------------------------------------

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

-- ---------------------------------------------------------------------------
-- 4. prices — one price per commodity, day and source
-- ---------------------------------------------------------------------------

CREATE TABLE prices (
    id INTEGER PRIMARY KEY,
    commodity_id INTEGER NOT NULL REFERENCES commodities (id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    -- Price per whole unit, scaled by the commodity's price_scale.
    price INTEGER NOT NULL CHECK (price >= 0),
    source TEXT NOT NULL CHECK (
        source IN (
            'manual', 'transaction', 'tiingo', 'alphavantage', 'goldprice',
            'metalcharts', 'import', 'gnucash'
        )
    ),
    fetched_at TEXT,
    UNIQUE (commodity_id, date, source)
);

CREATE INDEX idx_prices_commodity_date ON prices (commodity_id, date);

-- ---------------------------------------------------------------------------
-- 5. lots and lot_assignments — cost basis per purchase and what closed it
-- ---------------------------------------------------------------------------

CREATE TABLE lots (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts (id),
    commodity_id INTEGER NOT NULL REFERENCES commodities (id),
    open_split_id INTEGER NOT NULL REFERENCES splits (id) ON DELETE CASCADE,
    open_date TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    cost_cents INTEGER NOT NULL CHECK (cost_cents >= 0)
);

CREATE INDEX idx_lots_account_id ON lots (account_id);
CREATE INDEX idx_lots_commodity_id ON lots (commodity_id);
CREATE INDEX idx_lots_open_split_id ON lots (open_split_id);

CREATE TABLE lot_assignments (
    id INTEGER PRIMARY KEY,
    lot_id INTEGER NOT NULL REFERENCES lots (id) ON DELETE CASCADE,
    close_split_id INTEGER NOT NULL REFERENCES splits (id) ON DELETE CASCADE,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    cost_cents INTEGER NOT NULL,
    proceeds_cents INTEGER NOT NULL,
    term TEXT NOT NULL CHECK (term IN ('short', 'long'))
);

CREATE INDEX idx_lot_assignments_lot_id ON lot_assignments (lot_id);
CREATE INDEX idx_lot_assignments_close_split_id ON lot_assignments (close_split_id);
