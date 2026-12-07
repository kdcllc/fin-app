-- Stores the number of distinct transactions a finished reconciliation turned into y; NULL means the row was finished before 0.5.1.
ALTER TABLE reconciliations ADD COLUMN transaction_count INTEGER;
