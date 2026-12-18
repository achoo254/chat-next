-- The «Tình báo» bot is removed with the news it delivered (ADR 0051,
-- owner decision 18/12/2026): its per-user settings, the days its digests
-- went out and the jobs of its AI checks go, with no dump kept. The bot
-- itself is deleted by the server at its next start, as a deleted bot is
-- (botadmin.DeleteSystemBot: no token, pending updates or button presses,
-- its username released, its profile hidden; its user row stays), after
-- its private chats are deleted for both participants and their messages
-- purged (chat.DeleteBotChats): a chat_deleted update must reach the
-- members' devices, which SQL cannot send.
--
-- Contract: nothing in the server reads or writes these tables. Going down
-- makes them again, empty (as the Up of 0113 and 0114); the system role
-- column and its index stay as 0113 left them.

-- +goose Up

SET LOCAL lock_timeout = '5s';

DROP TABLE intel_bot_triage_jobs;
DROP TABLE intel_bot_digests;
DROP TABLE intel_bot_settings;

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- As the Up of 0113_system_bot_roles_intel_bot.sql, its tables only.

CREATE TABLE intel_bot_settings (
	user_id bigint PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
	-- The hour (Asia/Saigon) the daily digests go out from.
	digest_hour smallint NOT NULL DEFAULT 8 CHECK (digest_hour BETWEEN 0 AND 23),
	-- How many architecture items the daily digest lists.
	arch_top smallint NOT NULL DEFAULT 5 CHECK (arch_top BETWEEN 1 AND 20),
	intel_digest boolean NOT NULL DEFAULT true,
	arch_digest boolean NOT NULL DEFAULT true,
	updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE intel_bot_digests (
	user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	-- intel: the security digest; arch: the architecture top list;
	-- arch_week: the Monday link to the weekly architecture digest.
	kind text NOT NULL CHECK (kind IN ('intel', 'arch', 'arch_week')),
	-- The last day (Asia/Saigon) this digest was sent or found empty.
	last_day date NOT NULL,
	PRIMARY KEY (user_id, kind)
);

-- As the Up of 0114_intel_bot_triage_jobs.sql.

CREATE TABLE intel_bot_triage_jobs (
	id bigserial PRIMARY KEY,
	owner_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	-- intel: a security news item; arch: an architecture news item (both
	-- in the knowledge base, read through package kb).
	item_kind text NOT NULL CHECK (item_kind IN ('intel', 'arch')),
	item_id bigint NOT NULL,
	-- The machine chosen to read that kind of news when the owner pressed.
	machine_id bigint NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
	-- The bot's status message; seq 0 until it is sent.
	chat_id bigint NOT NULL,
	seq bigint NOT NULL DEFAULT 0,
	status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
	requested_at timestamptz NOT NULL DEFAULT now(),
	claimed_at timestamptz,
	finished_at timestamptz,
	CHECK (status <> 'pending' OR claimed_at IS NULL),
	CHECK (status <> 'running' OR claimed_at IS NOT NULL),
	CHECK ((status IN ('done', 'failed')) = (finished_at IS NOT NULL))
);
-- One open job per item and owner.
CREATE UNIQUE INDEX intel_bot_triage_jobs_open_key ON intel_bot_triage_jobs (owner_id, item_kind, item_id)
	WHERE status IN ('pending', 'running');
-- The open jobs of a machine, oldest first.
CREATE INDEX intel_bot_triage_jobs_machine_idx ON intel_bot_triage_jobs (machine_id, requested_at)
	WHERE status IN ('pending', 'running');
