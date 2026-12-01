-- The import of the previous knowledge base into this schema (ADR 0035).
--
-- One row at most: a schema holds one import or none. snapshot is the
-- fingerprint of the source the import was read from; every later step
-- (verify, the move to chat-read) works only with that same snapshot.
-- running: the files are being written, the content is not in yet. done:
-- everything is in. void: the switch went back to legacy afterwards, so this
-- import is never served nor continued; a new import goes into a clean
-- schema (the old one set aside as kb_void_<unix seconds>). report holds
-- counts, hashes and the owner's approvals, never content. imported_at is
-- the time the import used for what it decided (live links, revocations).
--
-- Expand-only: a new table that the previous binary never reads.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.import_runs (
	id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
	snapshot text NOT NULL CHECK (snapshot ~ '^[0-9a-f]{64}$'),
	state text NOT NULL CHECK (state IN ('running', 'done', 'void')),
	imported_at timestamptz NOT NULL,
	report jsonb NOT NULL DEFAULT '{}',
	finished_at timestamptz,
	verified_at timestamptz,
	voided_at timestamptz,
	CHECK ((state = 'void') = (voided_at IS NOT NULL)),
	CHECK (verified_at IS NULL OR finished_at IS NOT NULL)
);

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb.import_runs;
