-- The weekly digest and pattern notes of the Architecture menu: once a week
-- the reader machine has its AI write a digest of the week's architecture
-- news and up to five pattern notes, kept as ordinary private documents of
-- the owner in a collection «Kiến trúc» (so search and AI sessions find
-- them, and every rewrite is a new version). kb.arch_notes maps each digest
-- (by ISO week) and each pattern (by topic key) to its document, so the same
-- week or topic again writes a new version of the same document;
-- kb.arch_settings.notes_collection_id is the collection new ones go into.
-- A document deleted for good takes its row with it; the account's rows go
-- with the account (DeleteAccount) and a restore.
--
-- Expand-only: the previous binary never reads this table or column.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.arch_notes (
	owner_id    bigint NOT NULL,
	-- digest: the week's digest, note_key its ISO week (2026-W49);
	-- pattern: a pattern note, note_key its topic in kebab-case.
	kind        text NOT NULL CHECK (kind IN ('digest', 'pattern')),
	note_key    text NOT NULL CHECK (char_length(note_key) BETWEEN 1 AND 60),
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	created_at  timestamptz NOT NULL,
	updated_at  timestamptz NOT NULL,
	PRIMARY KEY (owner_id, kind, note_key),
	CHECK ((kind = 'digest' AND note_key ~ '^[0-9]{4}-W[0-9]{2}$') OR (kind = 'pattern' AND note_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'))
);
CREATE INDEX arch_notes_document_idx ON kb.arch_notes (document_id);

ALTER TABLE kb.arch_settings ADD COLUMN notes_collection_id uuid REFERENCES kb.collections (id) ON DELETE SET NULL;

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- The documents stay; only which week or topic each one is goes.
ALTER TABLE kb.arch_settings DROP COLUMN notes_collection_id;
DROP TABLE kb.arch_notes;
