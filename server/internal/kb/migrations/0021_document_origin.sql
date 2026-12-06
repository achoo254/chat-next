-- Where a document comes from, so the AI that writes into the knowledge base
-- on its own (ADR 0043) leaves a trace a person and a later export can read:
-- origin (human for every document written before, and for every one a
-- person writes), origin_ref (an id of the source: a session, a chat and a
-- range of its messages, news item ids; never words of the source),
-- ai_model, confidence (0 to 1, the writer's own) and reviewed_at (when the
-- owner looked at it). A new collection purpose, ai_inbox («AI ghi»), is the
-- one collection AI captures land in.
--
-- Expand-only: the previous binary never reads these columns, its inserts
-- take the defaults, and it never makes an ai_inbox collection.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE kb.documents
	ADD COLUMN origin text NOT NULL DEFAULT 'human'
		CHECK (origin IN ('human', 'ai_chat', 'ai_session', 'work_group', 'intel_digest', 'arch_digest')),
	ADD COLUMN origin_ref text CHECK (origin_ref ~ '^[A-Za-z0-9][A-Za-z0-9:._/-]{0,199}$'),
	ADD COLUMN ai_model text CHECK (ai_model ~ '^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$'),
	ADD COLUMN confidence real CHECK (confidence >= 0 AND confidence <= 1),
	ADD COLUMN reviewed_at timestamptz;

-- The Architecture menu's weekly digests and pattern notes were already
-- written by AI from the architecture news: they say so now.
UPDATE kb.documents d SET origin = 'arch_digest', origin_ref = n.kind || ':' || n.note_key
	FROM kb.arch_notes n WHERE n.document_id = d.id;

-- The daily cap of AI captures counts an owner's captured documents by day.
CREATE INDEX documents_owner_captured_idx ON kb.documents (owner_id, created_at) WHERE origin <> 'human';

ALTER TABLE kb.collections DROP CONSTRAINT collections_purpose_check;
ALTER TABLE kb.collections ADD CONSTRAINT collections_purpose_check CHECK (purpose IN ('memory', 'ai_inbox'));

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down keeps every document: the «AI ghi» collection becomes an
-- ordinary one, and only the trace of where documents came from goes.
UPDATE kb.collections SET purpose = NULL WHERE purpose = 'ai_inbox';
ALTER TABLE kb.collections DROP CONSTRAINT collections_purpose_check;
ALTER TABLE kb.collections ADD CONSTRAINT collections_purpose_check CHECK (purpose IN ('memory'));

DROP INDEX kb.documents_owner_captured_idx;
ALTER TABLE kb.documents
	DROP COLUMN reviewed_at,
	DROP COLUMN confidence,
	DROP COLUMN ai_model,
	DROP COLUMN origin_ref,
	DROP COLUMN origin;
