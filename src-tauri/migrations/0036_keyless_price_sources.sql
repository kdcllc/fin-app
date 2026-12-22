-- Migration 36 — keyless price sources (goal live-prices-keyless, task 01).
-- Yahoo Finance and CNBC need no key, so `yahoo` and `cnbc` become allowed values of
-- `commodities.quote_source` and `prices.source`. Alpha Vantage is no longer a quote source
-- (rows holding it become `yahoo`); `prices.source` keeps 'alphavantage' for old prices.
-- SQLite cannot change a CHECK in place, so both tables are rebuilt (12-step procedure;
-- foreign keys are OFF while migrations run and `foreign_key_check` must be clean). Every row
-- keeps its id, so accounts.commodity_id and lots.commodity_id keep pointing at the same rows.
-- Apart from the two CHECK lists the tables are identical to migration 35.

CREATE TABLE commodities_new (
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
        quote_source IN ('none', 'tiingo', 'yahoo', 'cnbc', 'goldprice', 'metalcharts')
    ),
    quote_symbol TEXT,
    collectible INTEGER NOT NULL DEFAULT 0 CHECK (collectible IN (0, 1)),
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO commodities_new
    (id, kind, symbol, name, exchange, cusip, quantity_scale, price_scale,
     quote_source, quote_symbol, collectible, archived, created_at)
SELECT id, kind, symbol, name, exchange, cusip, quantity_scale, price_scale,
       CASE quote_source WHEN 'alphavantage' THEN 'yahoo' ELSE quote_source END,
       quote_symbol, collectible, archived, created_at
FROM commodities;

CREATE TABLE prices_new (
    id INTEGER PRIMARY KEY,
    commodity_id INTEGER NOT NULL REFERENCES commodities (id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    -- Price per whole unit, scaled by the commodity's price_scale.
    price INTEGER NOT NULL CHECK (price >= 0),
    source TEXT NOT NULL CHECK (
        source IN (
            'manual', 'transaction', 'tiingo', 'alphavantage', 'yahoo', 'cnbc',
            'goldprice', 'metalcharts', 'import', 'gnucash'
        )
    ),
    fetched_at TEXT,
    UNIQUE (commodity_id, date, source)
);

INSERT INTO prices_new (id, commodity_id, date, price, source, fetched_at)
SELECT id, commodity_id, date, price, source, fetched_at FROM prices;

DROP TABLE prices;
DROP TABLE commodities;
ALTER TABLE commodities_new RENAME TO commodities;
ALTER TABLE prices_new RENAME TO prices;

CREATE UNIQUE INDEX idx_commodities_kind_symbol
    ON commodities (kind, symbol) WHERE symbol IS NOT NULL;
CREATE INDEX idx_prices_commodity_date ON prices (commodity_id, date);
