-- Module version 2: data-brokers letter templates and custom fields.
-- A singleton settings row holds the optional subject and body templates. Custom fields are
-- household-wide when member_id is NULL, else belong to one member.

ALTER TABLE privacy_settings ADD COLUMN letter_subject_template TEXT;

ALTER TABLE privacy_settings ADD COLUMN letter_body_template TEXT;

CREATE TABLE privacy_custom_fields (
    id INTEGER PRIMARY KEY,
    member_id INTEGER REFERENCES privacy_members (id) ON DELETE CASCADE,
    key TEXT NOT NULL CHECK (
        length(key) BETWEEN 1 AND 31 AND key NOT GLOB '*[^a-z0-9_]*' AND key GLOB '[a-z]*'
    ),
    label TEXT NOT NULL DEFAULT '',
    value TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    UNIQUE (member_id, key)
);

CREATE UNIQUE INDEX privacy_custom_fields_household_key
    ON privacy_custom_fields (key) WHERE member_id IS NULL;

CREATE INDEX privacy_custom_fields_member ON privacy_custom_fields (member_id);
