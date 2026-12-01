-- Schema kb holds the Knowledge Base (ADR 0035). Its tables come from a
-- migration set of their own (server/internal/kb/migrations), recorded in
-- kb.goose_db_version, so that set travels with the schema when the schema
-- alone is restored, and rebuilding the schema rebuilds its tables.
--
-- kb_anchor stays in public on purpose: a restore of schema kb alone leaves
-- it as it was. It mirrors the knowledge base switch (the state file outside
-- the database, package kb): a file and an anchor that differ refuse every
-- write. log_seq and log_hash are the last privacy log record whose effect
-- the database holds; 0 and empty until that log exists.
--
-- Expand-only: a new schema and a new table that the previous binary never
-- reads; nothing in public refers to schema kb.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE SCHEMA IF NOT EXISTS kb;

CREATE TABLE kb_anchor (
	id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
	switch_epoch bigint NOT NULL DEFAULT 0 CHECK (switch_epoch >= 0),
	switch_state text NOT NULL DEFAULT '' CHECK (switch_state IN ('', 'legacy', 'frozen', 'chat-read', 'chat')),
	log_seq bigint NOT NULL DEFAULT 0 CHECK (log_seq >= 0),
	log_hash bytea NOT NULL DEFAULT ''
);
INSERT INTO kb_anchor DEFAULT VALUES;

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb_anchor;
-- Fails while schema kb still has tables: going down never drops knowledge
-- base data.
DROP SCHEMA kb;
