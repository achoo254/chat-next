-- The «Tình báo» bot's AI checks (ADR 0044): the owner presses «Nhờ AI
-- đối chiếu» under a news item, the bot answers with a status message and
-- records a job here; the owner's reader machine takes it at its next look
-- (a lease of 10 minutes), runs the check read-only and posts the result,
-- which replaces the status message. No text is kept: a job names the item,
-- the machine and the status message only, and a finished job is deleted
-- a day later.
--
-- Expand-only: a new table; the previous binary ignores it.

-- +goose Up

SET LOCAL lock_timeout = '5s';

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

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Jobs hold no data of their own: going down only drops the open requests,
-- whose status messages stay as they are.
DROP TABLE intel_bot_triage_jobs;
