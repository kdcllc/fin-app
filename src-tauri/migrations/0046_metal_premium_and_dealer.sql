-- Migration 46 — metal products valued by spot + premium, and dealer prices.
--
-- 1. metal_products gets a third `value_by`: 'premium' = melt value plus a premium the user
--    sets, either per piece (integer cents, may be negative for a buy-back value) or as a
--    percent of melt (basis points: 1 = 0.01 %, from -100 % to +1000 %). `price_url` is an
--    optional https link to the product at a dealer, opened by "Check price".
--    SQLite cannot change a CHECK in place, so the table is rebuilt (foreign keys are OFF while
--    migrations run and `foreign_key_check` must be clean). Every row keeps its commodity id;
--    apart from the new columns and the value_by list the table is identical to migration 38.
-- 2. prices gets an optional `dealer`: where a typed ("manual") price was read, e.g. APMEX.

CREATE TABLE metal_products_new (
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

INSERT INTO metal_products_new
    (commodity_id, metal, form, fineness_ppm, weight_unit, fine_weight, gross_weight,
     value_by, series, mint, country, year)
SELECT commodity_id, metal, form, fineness_ppm, weight_unit, fine_weight, gross_weight,
       value_by, series, mint, country, year
FROM metal_products;

DROP TABLE metal_products;
ALTER TABLE metal_products_new RENAME TO metal_products;
CREATE INDEX idx_metal_products_metal ON metal_products (metal);

ALTER TABLE prices ADD COLUMN dealer TEXT CHECK (dealer IS NULL OR length(dealer) BETWEEN 1 AND 60);
