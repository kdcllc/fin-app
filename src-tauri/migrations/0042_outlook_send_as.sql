-- Optional alias to send as (the signed-in account stays the primary one).
ALTER TABLE outlook_connections ADD COLUMN send_as TEXT;
ALTER TABLE privacy_outlook ADD COLUMN send_as TEXT;
