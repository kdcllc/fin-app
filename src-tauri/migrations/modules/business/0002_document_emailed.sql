-- Module version 2: record when a generated invoice/estimate document was emailed.
-- Documents made before this version carry no record, so every PDF/Excel/attachment document of
-- an invoice or estimate that is already sent (sent_at set, or any status but draft) is backfilled
-- as emailed; documents of drafts stay unemailed.

ALTER TABLE invoice_documents ADD COLUMN emailed_at TEXT NULL;

ALTER TABLE estimate_documents ADD COLUMN emailed_at TEXT NULL;

UPDATE invoice_documents
SET emailed_at = COALESCE(
    (SELECT i.sent_at FROM invoices i WHERE i.id = invoice_documents.invoice_id),
    created_at
)
WHERE kind IN ('pdf', 'xlsx', 'attachment')
  AND invoice_id IN (SELECT id FROM invoices WHERE sent_at IS NOT NULL OR status <> 'draft');

UPDATE estimate_documents
SET emailed_at = COALESCE(
    (SELECT e.sent_at FROM estimates e WHERE e.id = estimate_documents.estimate_id),
    created_at
)
WHERE kind IN ('pdf', 'xlsx', 'attachment')
  AND estimate_id IN (SELECT id FROM estimates WHERE sent_at IS NOT NULL OR status <> 'draft');
