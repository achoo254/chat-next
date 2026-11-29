-- Triage of the alert groups posted into the operators' group (package
-- hooks, triage.go): the level each group got once (urgent, watch, minor),
-- so a repeat or a resolve keeps it without asking again, and the minor
-- groups waiting for the hourly digest (pending). Kept 30 days after the
-- last update. Expand-only: a new table the previous binary ignores.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE alert_triage (
	hook_id text NOT NULL REFERENCES incoming_hooks (id) ON DELETE CASCADE,
	group_key text NOT NULL,
	level text NOT NULL,
	-- Who decided: 'label' (severity critical), 'jev', or 'fallback'.
	decided_by text NOT NULL,
	name text NOT NULL,
	summary text NOT NULL DEFAULT '',
	status text NOT NULL DEFAULT '',
	-- A minor group changed since the last digest.
	pending boolean NOT NULL DEFAULT false,
	updated_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (hook_id, group_key)
);
CREATE INDEX alert_triage_pending_idx ON alert_triage (hook_id) WHERE pending;
CREATE INDEX alert_triage_updated_idx ON alert_triage (updated_at);

-- +goose Down

DROP TABLE alert_triage;
