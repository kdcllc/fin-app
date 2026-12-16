-- Migration 25 — check numbers, business tax setup (goal business-tax-and-settings, task 01).
--
-- 1. transactions.check_number, backfilled from the memo texts the importers wrote.
-- 2. businesses.legal_structure / tax_treatment (NULL = not set).
-- 3. business_accounts (an account belongs to at most one business), per-transaction
--    business overrides and per-business tax-line mappings.
-- 4. v_ai_transactions gains a trailing check_number column.

ALTER TABLE transactions ADD COLUMN check_number TEXT NULL
    CHECK (check_number IS NULL OR (length(check_number) BETWEEN 1 AND 20));

-- Statement imports: `Check <digits>` and `Check <digits> — <rest>` (em dash U+2014).
UPDATE transactions SET check_number = substr(memo, 7), memo = NULL
WHERE check_number IS NULL AND id IN (SELECT sil.transaction_id FROM statement_import_lines sil WHERE sil.action = 'created' AND sil.account_id IN (SELECT a.id FROM accounts a WHERE a.type = 'ASSET' AND a.subtype IN ('bank', 'savings')))
  AND memo GLOB 'Check [0-9]*' AND (substr(memo, 7) NOT GLOB '*[^0-9]*' AND length(substr(memo, 7)) BETWEEN 1 AND 20);

UPDATE transactions SET check_number = substr(memo, 7, instr(memo, ' — ') - 7), memo = substr(memo, instr(memo, ' — ') + 3)
WHERE check_number IS NULL AND id IN (SELECT sil.transaction_id FROM statement_import_lines sil WHERE sil.action = 'created' AND sil.account_id IN (SELECT a.id FROM accounts a WHERE a.type = 'ASSET' AND a.subtype IN ('bank', 'savings')))
  AND memo GLOB 'Check [0-9]*' AND instr(memo, ' — ') > 7 AND (substr(memo, 7, instr(memo, ' — ') - 7) NOT GLOB '*[^0-9]*' AND length(substr(memo, 7, instr(memo, ' — ') - 7)) BETWEEN 1 AND 20) AND length(substr(memo, instr(memo, ' — ') + 3)) > 0;

-- GnuCash: `(#<digits>)` and `<text> (#<digits>)`; at least one split on a bank or savings account.
UPDATE transactions SET check_number = substr(substr(memo, 1, length(memo) - 1), length(rtrim(substr(memo, 1, length(memo) - 1), '0123456789')) + 1), memo = NULL
WHERE check_number IS NULL AND source = 'gnucash' AND id IN (SELECT s.transaction_id FROM splits s WHERE s.account_id IN (SELECT a.id FROM accounts a WHERE a.type = 'ASSET' AND a.subtype IN ('bank', 'savings')))
  AND memo GLOB '(#[0-9]*)' AND rtrim(substr(memo, 1, length(memo) - 1), '0123456789') = '(#' AND (substr(substr(memo, 1, length(memo) - 1), length(rtrim(substr(memo, 1, length(memo) - 1), '0123456789')) + 1) NOT GLOB '*[^0-9]*' AND length(substr(substr(memo, 1, length(memo) - 1), length(rtrim(substr(memo, 1, length(memo) - 1), '0123456789')) + 1)) BETWEEN 1 AND 20);

UPDATE transactions SET check_number = substr(substr(memo, 1, length(memo) - 1), length(rtrim(substr(memo, 1, length(memo) - 1), '0123456789')) + 1), memo = substr(rtrim(substr(memo, 1, length(memo) - 1), '0123456789'), 1, length(rtrim(substr(memo, 1, length(memo) - 1), '0123456789')) - 3)
WHERE check_number IS NULL AND source = 'gnucash' AND id IN (SELECT s.transaction_id FROM splits s WHERE s.account_id IN (SELECT a.id FROM accounts a WHERE a.type = 'ASSET' AND a.subtype IN ('bank', 'savings')))
  AND memo GLOB '* (#[0-9]*)' AND rtrim(substr(memo, 1, length(memo) - 1), '0123456789') GLOB '* (#' AND length(rtrim(substr(memo, 1, length(memo) - 1), '0123456789')) > 3 AND (substr(substr(memo, 1, length(memo) - 1), length(rtrim(substr(memo, 1, length(memo) - 1), '0123456789')) + 1) NOT GLOB '*[^0-9]*' AND length(substr(substr(memo, 1, length(memo) - 1), length(rtrim(substr(memo, 1, length(memo) - 1), '0123456789')) + 1)) BETWEEN 1 AND 20);

-- QuickBooks: `<type> #<digits>` and `<type> #<digits>: <rest>` become `<type>` and `<type>: <rest>`.
UPDATE transactions SET check_number = CASE WHEN instr(substr(memo, 8), ': ') > 0 THEN substr(substr(memo, 8), 1, instr(substr(memo, 8), ': ') - 1) ELSE substr(memo, 8) END,
    memo = substr(memo, 1, 5) || CASE WHEN instr(substr(memo, 8), ': ') > 0 THEN substr(substr(memo, 8), instr(substr(memo, 8), ': ')) ELSE '' END
WHERE check_number IS NULL AND id IN (SELECT q.transaction_id FROM quickbooks_import_txns q WHERE q.linked = 0)
  AND memo LIKE 'Check #%' AND ((CASE WHEN instr(substr(memo, 8), ': ') > 0 THEN substr(substr(memo, 8), 1, instr(substr(memo, 8), ': ') - 1) ELSE substr(memo, 8) END) NOT GLOB '*[^0-9]*' AND length((CASE WHEN instr(substr(memo, 8), ': ') > 0 THEN substr(substr(memo, 8), 1, instr(substr(memo, 8), ': ') - 1) ELSE substr(memo, 8) END)) BETWEEN 1 AND 20);

UPDATE transactions SET check_number = CASE WHEN instr(substr(memo, 23), ': ') > 0 THEN substr(substr(memo, 23), 1, instr(substr(memo, 23), ': ') - 1) ELSE substr(memo, 23) END,
    memo = substr(memo, 1, 20) || CASE WHEN instr(substr(memo, 23), ': ') > 0 THEN substr(substr(memo, 23), instr(substr(memo, 23), ': ')) ELSE '' END
WHERE check_number IS NULL AND id IN (SELECT q.transaction_id FROM quickbooks_import_txns q WHERE q.linked = 0)
  AND memo LIKE 'Bill Payment (Check) #%' AND ((CASE WHEN instr(substr(memo, 23), ': ') > 0 THEN substr(substr(memo, 23), 1, instr(substr(memo, 23), ': ') - 1) ELSE substr(memo, 23) END) NOT GLOB '*[^0-9]*' AND length((CASE WHEN instr(substr(memo, 23), ': ') > 0 THEN substr(substr(memo, 23), 1, instr(substr(memo, 23), ': ') - 1) ELSE substr(memo, 23) END)) BETWEEN 1 AND 20);

UPDATE transactions SET check_number = CASE WHEN instr(substr(memo, 18), ': ') > 0 THEN substr(substr(memo, 18), 1, instr(substr(memo, 18), ': ') - 1) ELSE substr(memo, 18) END,
    memo = substr(memo, 1, 15) || CASE WHEN instr(substr(memo, 18), ': ') > 0 THEN substr(substr(memo, 18), instr(substr(memo, 18), ': ')) ELSE '' END
WHERE check_number IS NULL AND id IN (SELECT q.transaction_id FROM quickbooks_import_txns q WHERE q.linked = 0)
  AND memo LIKE 'Bill Pmt -Check #%' AND ((CASE WHEN instr(substr(memo, 18), ': ') > 0 THEN substr(substr(memo, 18), 1, instr(substr(memo, 18), ': ') - 1) ELSE substr(memo, 18) END) NOT GLOB '*[^0-9]*' AND length((CASE WHEN instr(substr(memo, 18), ': ') > 0 THEN substr(substr(memo, 18), 1, instr(substr(memo, 18), ': ') - 1) ELSE substr(memo, 18) END)) BETWEEN 1 AND 20);

UPDATE transactions SET check_number = CASE WHEN instr(substr(memo, 10), ': ') > 0 THEN substr(substr(memo, 10), 1, instr(substr(memo, 10), ': ') - 1) ELSE substr(memo, 10) END,
    memo = substr(memo, 1, 7) || CASE WHEN instr(substr(memo, 10), ': ') > 0 THEN substr(substr(memo, 10), instr(substr(memo, 10), ': ')) ELSE '' END
WHERE check_number IS NULL AND id IN (SELECT q.transaction_id FROM quickbooks_import_txns q WHERE q.linked = 0)
  AND memo LIKE 'BILLPMT #%' AND ((CASE WHEN instr(substr(memo, 10), ': ') > 0 THEN substr(substr(memo, 10), 1, instr(substr(memo, 10), ': ') - 1) ELSE substr(memo, 10) END) NOT GLOB '*[^0-9]*' AND length((CASE WHEN instr(substr(memo, 10), ': ') > 0 THEN substr(substr(memo, 10), 1, instr(substr(memo, 10), ': ') - 1) ELSE substr(memo, 10) END)) BETWEEN 1 AND 20);

UPDATE transactions SET check_number = CASE WHEN instr(substr(memo, 11), ': ') > 0 THEN substr(substr(memo, 11), 1, instr(substr(memo, 11), ': ') - 1) ELSE substr(memo, 11) END,
    memo = substr(memo, 1, 8) || CASE WHEN instr(substr(memo, 11), ': ') > 0 THEN substr(substr(memo, 11), instr(substr(memo, 11), ': ')) ELSE '' END
WHERE check_number IS NULL AND id IN (SELECT q.transaction_id FROM quickbooks_import_txns q WHERE q.linked = 0)
  AND memo LIKE 'Paycheck #%' AND ((CASE WHEN instr(substr(memo, 11), ': ') > 0 THEN substr(substr(memo, 11), 1, instr(substr(memo, 11), ': ') - 1) ELSE substr(memo, 11) END) NOT GLOB '*[^0-9]*' AND length((CASE WHEN instr(substr(memo, 11), ': ') > 0 THEN substr(substr(memo, 11), 1, instr(substr(memo, 11), ': ') - 1) ELSE substr(memo, 11) END)) BETWEEN 1 AND 20);

-- Businesses: legal structure and tax treatment.
ALTER TABLE businesses ADD COLUMN legal_structure TEXT NULL
    CHECK (legal_structure IS NULL OR legal_structure IN
        ('sole_proprietor', 'single_member_llc', 'multi_member_llc', 'partnership', 'corporation'));
ALTER TABLE businesses ADD COLUMN tax_treatment TEXT NULL
    CHECK (tax_treatment IS NULL OR tax_treatment IN
        ('schedule_c', 'form_1065', 'form_1120s', 'form_1120'));

-- The accounts a business uses; an account belongs to at most one business.
CREATE TABLE business_accounts (
    account_id INTEGER PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
    business_id INTEGER NOT NULL REFERENCES businesses (id) ON DELETE CASCADE
);
CREATE INDEX idx_business_accounts_business ON business_accounts (business_id);

INSERT INTO business_accounts (account_id, business_id)
SELECT account_id, MIN(business_id)
FROM business_deposit_accounts
GROUP BY account_id
HAVING COUNT(DISTINCT business_id) = 1;

-- Per-transaction override; a NULL business_id means "not a business transaction".
CREATE TABLE business_transaction_overrides (
    transaction_id INTEGER PRIMARY KEY REFERENCES transactions (id) ON DELETE CASCADE,
    business_id INTEGER NULL REFERENCES businesses (id) ON DELETE CASCADE
);
CREATE INDEX idx_business_transaction_overrides_business
    ON business_transaction_overrides (business_id);

-- Which tax-form line an account's totals belong to, per business.
CREATE TABLE business_tax_lines (
    business_id INTEGER NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    line_key TEXT NOT NULL,
    PRIMARY KEY (business_id, account_id)
);

DROP VIEW v_ai_transactions;
CREATE VIEW v_ai_transactions AS
SELECT t.id AS id,
       t.date AS date,
       p.name AS payee,
       t.memo AS memo,
       t.check_number AS check_number
FROM transactions t
LEFT JOIN payees p ON p.id = t.payee_id;
