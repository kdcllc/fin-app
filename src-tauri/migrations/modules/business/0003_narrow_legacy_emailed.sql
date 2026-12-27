-- Module version 3: narrow the version 2 backfill. Version 2 marked every PDF/Excel document of an
-- already-sent invoice or estimate as emailed. Only the files that actually went out keep the mark:
-- for each parent and kind, the newest document created at or before a send moment (the parent's
-- sent_at and, for invoices, each reminder). Other backfilled PDF/Excel versions become deletable.
-- A row counts as backfilled by v2 when emailed_at equals COALESCE(parent.sent_at, created_at);
-- marks written by a real send are ISO times of the send and never match. Attachments are untouched.
-- Timestamps differ in format, so every comparison goes through julianday(). A date-only send moment
-- (tracker import, date-only reminder) is a local calendar date and means the END of that local day:
-- datetime(d, '+1 day', 'utc') converts local midnight of the next day to UTC.

UPDATE invoice_documents
SET emailed_at = NULL
WHERE kind IN ('pdf', 'xlsx')
  AND emailed_at IS NOT NULL
  AND emailed_at = COALESCE((SELECT i.sent_at FROM invoices i WHERE i.id = invoice_documents.invoice_id), created_at)
  AND id NOT IN (
    SELECT d.id
    FROM invoice_documents d
    JOIN (
        SELECT i.id AS invoice_id, CASE WHEN length(i.sent_at) = 10 THEN datetime(i.sent_at, '+1 day', 'utc') ELSE i.sent_at END AS t FROM invoices i WHERE i.sent_at IS NOT NULL
        UNION ALL
        SELECT r.invoice_id,
               CASE WHEN length(r.reminded_at) = 10 THEN datetime(r.reminded_at, '+1 day', 'utc') ELSE r.reminded_at END
        FROM invoice_reminders r
    ) s ON s.invoice_id = d.invoice_id
    WHERE d.kind IN ('pdf', 'xlsx')
      AND julianday(d.created_at) <= julianday(s.t)
      AND NOT EXISTS (
        SELECT 1 FROM invoice_documents d2
        WHERE d2.invoice_id = d.invoice_id AND d2.kind = d.kind
          AND julianday(d2.created_at) <= julianday(s.t)
          AND (julianday(d2.created_at) > julianday(d.created_at)
               OR (julianday(d2.created_at) = julianday(d.created_at) AND d2.id > d.id))
      )
  );

UPDATE estimate_documents
SET emailed_at = NULL
WHERE kind IN ('pdf', 'xlsx')
  AND emailed_at IS NOT NULL
  AND emailed_at = COALESCE((SELECT e.sent_at FROM estimates e WHERE e.id = estimate_documents.estimate_id), created_at)
  AND id NOT IN (
    SELECT d.id
    FROM estimate_documents d
    JOIN (
        SELECT e.id AS estimate_id, CASE WHEN length(e.sent_at) = 10 THEN datetime(e.sent_at, '+1 day', 'utc') ELSE e.sent_at END AS t FROM estimates e WHERE e.sent_at IS NOT NULL
    ) s ON s.estimate_id = d.estimate_id
    WHERE d.kind IN ('pdf', 'xlsx')
      AND julianday(d.created_at) <= julianday(s.t)
      AND NOT EXISTS (
        SELECT 1 FROM estimate_documents d2
        WHERE d2.estimate_id = d.estimate_id AND d2.kind = d.kind
          AND julianday(d2.created_at) <= julianday(s.t)
          AND (julianday(d2.created_at) > julianday(d.created_at)
               OR (julianday(d2.created_at) = julianday(d.created_at) AND d2.id > d.id))
      )
  );
