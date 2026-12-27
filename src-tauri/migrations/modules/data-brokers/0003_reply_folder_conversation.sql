-- Module version 3: data-brokers reply matching and Junk memory.
-- privacy_letters.conversation_id: the Outlook conversation id of the sent letter (NULL when
-- Outlook did not report one). privacy_replies.folder: 'inbox' or 'junk' (NULL for rows stored
-- before this version).

ALTER TABLE privacy_letters ADD COLUMN conversation_id TEXT;

ALTER TABLE privacy_replies ADD COLUMN folder TEXT CHECK (folder IS NULL OR folder IN ('inbox', 'junk'));
