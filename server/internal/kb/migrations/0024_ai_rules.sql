-- The user's AI rules (ADR 0047): the instruction files the user wrote for
-- their AI tools (Claude Code's ~/.claude/rules/*.md), kept the same on
-- every machine by tunelo. One row per file name; a rule removed keeps its
-- row (deleted, with its last text) so every machine learns to remove it.
-- version goes up by one with each change, which a machine sends back as
-- the version it read, so two machines never overwrite each other unseen.
-- updated_by is the machine that made the change. Deleted with the account
-- (DeleteAccount), exported as kb/ai_rules.json.
--
-- Expand-only: the previous binary never reads this table.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.ai_rules (
	owner_id   bigint NOT NULL,
	name       text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,76}\.md$'),
	body       text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 65536),
	version    integer NOT NULL CHECK (version >= 1),
	deleted    boolean NOT NULL DEFAULT false,
	updated_by text NOT NULL CHECK (updated_by ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
	updated_at timestamptz NOT NULL,
	PRIMARY KEY (owner_id, name)
);

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb.ai_rules;
