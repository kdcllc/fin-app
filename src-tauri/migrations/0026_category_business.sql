-- Migration 26 — business setting per expense category (goal help-ask-business-categories, task 01).
--
-- A row with a business = the category (and its sub-categories) always belongs to that business;
-- business_id NULL = never a business; no row = automatic (follows the account). No data is moved.
CREATE TABLE business_category_rules (
    account_id INTEGER PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
    business_id INTEGER NULL REFERENCES businesses (id) ON DELETE CASCADE
);

CREATE INDEX idx_business_category_rules_business ON business_category_rules (business_id);
