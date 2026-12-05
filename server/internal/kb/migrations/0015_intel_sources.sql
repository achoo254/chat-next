-- The intelligence sources of an owner (ADR 0041): the chats their tunelo
-- machine reads for security news, one list for the account, and how far
-- each was read, so another machine picks up where the last one stopped.
-- kb.intel_reader names the one machine the owner chose to read them (it
-- must hold an Advisor key; the web offers only those). Only that machine
-- moves a source's read position and state. No message text is kept here:
-- titles, ids, positions and a short state. Deleted with the account
-- (DeleteAccount).
--
-- Expand-only: the previous binary never reads these tables.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.intel_sources (
	owner_id   bigint NOT NULL,
	chat_id    bigint NOT NULL CHECK (chat_id > 0),
	title      text NOT NULL DEFAULT '' CHECK (char_length(title) <= 120),
	-- "telegram", "zalo", or "" for Chat itself.
	app        text NOT NULL DEFAULT '' CHECK (app ~ '^[a-z0-9_-]{0,32}$'),
	-- The newest message read; NULL until the reader noted the chat's
	-- newest message (nothing older is ever read).
	seen_seq   bigint CHECK (seen_seq >= 0),
	state      text NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'hidden', 'no_ai', 'error')),
	error      text CHECK (error ~ '^[a-z_]{1,48}$'),
	-- When the reader last read it; NULL before its first read.
	read_at    timestamptz,
	created_at timestamptz NOT NULL,
	PRIMARY KEY (owner_id, chat_id)
);

CREATE TABLE kb.intel_reader (
	owner_id     bigint PRIMARY KEY,
	-- public.machines.id of the chosen machine.
	machine_id   bigint NOT NULL CHECK (machine_id > 0),
	-- Its name when chosen, shown if the machine is removed later.
	machine_name text NOT NULL DEFAULT '' CHECK (char_length(machine_name) <= 64),
	chosen_at    timestamptz NOT NULL,
	-- When the machine last reported; NULL until it first did.
	seen_at      timestamptz
);

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb.intel_reader;
DROP TABLE kb.intel_sources;
