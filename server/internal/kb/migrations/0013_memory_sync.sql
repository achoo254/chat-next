-- The machines that sync the memory of their AI tools (Claude Code, Codex,
-- Antigravity) with the user's memory topics (ADR 0040): what each did last,
-- for the Knowledge «Nguồn dữ liệu» page, and the lease that lets one
-- machine at a time tidy the memory with its AI. Counts and a short error
-- code only, never a fact. Deleted with the account (DeleteAccount).
--
-- Expand-only: the previous binary never reads these tables.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.memory_sync_machines (
	user_id         bigint NOT NULL,
	machine         text NOT NULL CHECK (machine ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
	tools           text[] NOT NULL DEFAULT '{}' CHECK (cardinality(tools) <= 8),
	harvested_at    timestamptz,
	harvested       integer NOT NULL DEFAULT 0 CHECK (harvested >= 0),
	rendered_at     timestamptz,
	rendered        integer NOT NULL DEFAULT 0 CHECK (rendered >= 0),
	consolidated_at timestamptz,
	changes         integer NOT NULL DEFAULT 0 CHECK (changes >= 0),
	error           text CHECK (error ~ '^[a-z_]{1,48}$'),
	seen_at         timestamptz NOT NULL,
	PRIMARY KEY (user_id, machine)
);

CREATE TABLE kb.memory_sync_lease (
	user_id bigint PRIMARY KEY,
	machine text NOT NULL,
	until   timestamptz NOT NULL
);

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb.memory_sync_lease;
DROP TABLE kb.memory_sync_machines;
