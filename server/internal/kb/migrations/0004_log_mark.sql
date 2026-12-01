-- The privacy log mark that travels with schema kb (ADR 0035).
--
-- public.kb_anchor keeps the last privacy log record whose effect the
-- database holds, and stays where it is when schema kb alone is restored.
-- log_mark keeps the same record inside schema kb, so it goes back with the
-- schema. Every write that logs a record updates both in its transaction;
-- while they differ (schema kb restored, the log not applied yet) the
-- knowledge base accepts no write and serves nobody but each owner.
--
-- Expand-only: a new table that the previous binary never reads.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.log_mark (
	id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
	log_seq bigint NOT NULL DEFAULT 0 CHECK (log_seq >= 0),
	log_hash bytea NOT NULL DEFAULT ''
);
-- Starts at nothing logged, never copied from the anchor: a schema restored
-- from a dump older than this table must not look up to date.
INSERT INTO kb.log_mark DEFAULT VALUES;

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb.log_mark;
