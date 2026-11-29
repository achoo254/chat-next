-- Alerts of the operators' group waiting for a level (package hooks,
-- triage_wait.go): the TypeSafe key is the account's and stays on the
-- operator's machine, so a new alert group that is not critical waits here
-- until a machine of the operator sends Jev's level (level, sure) or the
-- wait ends, and is then posted. alert holds only what Jev reads (name,
-- severity, summary, host, app, count); notification is the parsed message
-- to post. version moves with every update of the waiting row, so a row is
-- only removed once its newest notification went out. Expand-only: a new
-- table the previous binary ignores.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE alert_triage_waiting (
	id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	hook_id text NOT NULL REFERENCES incoming_hooks (id) ON DELETE CASCADE,
	group_key text NOT NULL,
	alert jsonb NOT NULL,
	notification jsonb NOT NULL,
	received_at timestamptz NOT NULL DEFAULT now(),
	-- The notification's own time; an older update never replaces a newer one.
	source_ts timestamptz,
	version integer NOT NULL DEFAULT 1,
	-- Jev's pick sent by a machine: 'urgent', 'watch' or 'minor'.
	level text CHECK (level IN ('urgent', 'watch', 'minor')),
	sure double precision,
	UNIQUE (hook_id, group_key)
);
CREATE INDEX alert_triage_waiting_received_idx ON alert_triage_waiting (received_at);

-- +goose Down

DROP TABLE alert_triage_waiting;
