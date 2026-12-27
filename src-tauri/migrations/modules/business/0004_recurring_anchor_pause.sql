-- Module version 4: recurring schedules keep their anchor day of the month and the reason they were
-- paused automatically.
--   anchor_day    the day of the month a monthly schedule runs on (1-31). Month-end clamping no
--                 longer drifts: Jan 31 -> Feb 28 -> Mar 31. Existing schedules take the day of
--                 their next run date, the best anchor still known.
--   paused_reason set to 'source_voided' when voiding the source invoice paused the schedule;
--                 NULL otherwise. Cleared when the schedule is resumed.
-- A schedule that is still active but whose source invoice is already void is paused now, so it
-- stops generating drafts (the same rule that applies from this version on).

ALTER TABLE recurring_schedules ADD COLUMN anchor_day INTEGER NULL CHECK (anchor_day IS NULL OR (anchor_day BETWEEN 1 AND 31));

ALTER TABLE recurring_schedules ADD COLUMN paused_reason TEXT NULL CHECK (paused_reason IS NULL OR paused_reason IN ('source_voided'));

UPDATE recurring_schedules
SET anchor_day = CAST(SUBSTR(next_run_date, 9, 2) AS INTEGER)
WHERE frequency = 'monthly';

UPDATE recurring_schedules
SET active = 0, paused_reason = 'source_voided'
WHERE active = 1
  AND source_invoice_id IN (SELECT id FROM invoices WHERE status = 'void');
