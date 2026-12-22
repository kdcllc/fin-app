-- Migration 38 — precious-metal product details (goal investments-metals, phase 4).
--
-- Adds one table, `metal_products`, that holds the details of a metal product
-- (coin, bar or round): metal, form, fineness, weight and how it is valued.
-- Every change is additive and integer-only: one new table and one index; no
-- existing table changes. Weights are kept in the unit the user typed.
--
-- No REAL columns. Money is integer cents; weights and fineness are integers.

-- ---------------------------------------------------------------------------
-- 9. metal_products — product details of a metal commodity
-- ---------------------------------------------------------------------------

-- A row exists only for a metal PRODUCT (coin, bar, round), never for a
-- per-metal spot commodity (kind `metal`, symbol XAU/XAG/XPT/XPD, priced per
-- troy ounce).
-- `fineness_ppm` is parts per million (0.9999 -> 999900).
-- `fine_weight` and `gross_weight` are per piece, in `weight_unit`, scaled by
-- 1,000,000 (micro-ounces or micrograms). They are stored as typed and never
-- converted; 1 troy oz = 31.1034768 g exactly, applied only in calculations.
-- Quantity on splits and lots is pieces, at the commodity's `quantity_scale`.
-- `value_by = 'price'` values the product by its own prices instead of melt.
-- The collectible flag stays on `commodities`.
CREATE TABLE metal_products (
    commodity_id INTEGER PRIMARY KEY REFERENCES commodities (id) ON DELETE CASCADE,
    metal TEXT NOT NULL CHECK (metal IN ('gold', 'silver', 'platinum', 'palladium')),
    form TEXT NOT NULL CHECK (form IN ('coin', 'bar', 'round', 'other')),
    fineness_ppm INTEGER NOT NULL CHECK (fineness_ppm BETWEEN 1 AND 1000000),
    weight_unit TEXT NOT NULL CHECK (weight_unit IN ('troy_oz', 'gram')),
    fine_weight INTEGER NOT NULL CHECK (fine_weight > 0),
    gross_weight INTEGER CHECK (gross_weight IS NULL OR gross_weight >= fine_weight),
    value_by TEXT NOT NULL DEFAULT 'melt' CHECK (value_by IN ('melt', 'price')),
    series TEXT CHECK (series IS NULL OR length(series) BETWEEN 1 AND 100),
    mint TEXT CHECK (mint IS NULL OR length(mint) BETWEEN 1 AND 100),
    country TEXT CHECK (country IS NULL OR length(country) BETWEEN 1 AND 100),
    year INTEGER CHECK (year IS NULL OR year BETWEEN 1000 AND 9999)
);

CREATE INDEX idx_metal_products_metal ON metal_products (metal);
