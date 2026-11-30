-- What a reply analysis was handed when it began, kept until its result
-- comes: one row per run in reply_run_contexts, at most 15 minutes plus one
-- round of the cleanup (package replyassist).
--
-- profiles: {"<user_id>": {"revision", "incarnation", "may_update"}} of the
-- profiles handed to the run. A result writes to those only, while they are
-- still what the run read. Ids and numbers, never a name or a text.
-- reply_analysis_runs.has_context tells a run whose row is gone (its result
-- is refused) from one the previous binary began (no row ever).
--
-- The row goes when the run finishes, also when the previous binary
-- finishes it. Every new run removes rows past their time, and the triggers
-- of 0095 remove those of a chat the owner hides, leaves or clears.
-- Clean-ups of many rows skip locked ones: whoever holds one is removing it,
-- or its chat is locked by a result being stored. No foreign key to people
-- or chats: an id may stay until the row expires.
--
-- Expand-only: the previous binary neither reads nor writes the table.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE reply_analysis_runs ADD COLUMN has_context boolean NOT NULL DEFAULT false;

CREATE TABLE reply_run_contexts (
	run_id bigint PRIMARY KEY REFERENCES reply_analysis_runs (id) ON DELETE CASCADE,
	owner_id bigint NOT NULL,
	chat_id bigint NOT NULL,
	expires_at timestamptz NOT NULL,
	profiles jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(profiles) = 'object')
);
CREATE INDEX reply_run_contexts_owner_chat_idx ON reply_run_contexts (owner_id, chat_id);
CREATE INDEX reply_run_contexts_expires_idx ON reply_run_contexts (expires_at);

-- +goose StatementBegin
CREATE FUNCTION reply_run_finished() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM reply_run_contexts WHERE run_id = NEW.id;
	RETURN NULL;
END
$$;
-- +goose StatementEnd

CREATE TRIGGER reply_analysis_runs_finished AFTER UPDATE OF finished_at ON reply_analysis_runs
	FOR EACH ROW WHEN (NEW.finished_at IS NOT NULL AND OLD.finished_at IS NULL)
	EXECUTE FUNCTION reply_run_finished();

-- +goose StatementBegin
CREATE FUNCTION reply_run_contexts_expire() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	WITH gone AS MATERIALIZED (
		SELECT run_id FROM reply_run_contexts WHERE expires_at <= clock_timestamp()
		ORDER BY run_id LIMIT 100 FOR UPDATE SKIP LOCKED)
	DELETE FROM reply_run_contexts c USING gone WHERE c.run_id = gone.run_id;
	RETURN NULL;
END
$$;
-- +goose StatementEnd

CREATE TRIGGER reply_analysis_runs_expire_contexts AFTER INSERT ON reply_analysis_runs
	FOR EACH STATEMENT EXECUTE FUNCTION reply_run_contexts_expire();

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TRIGGER reply_analysis_runs_expire_contexts ON reply_analysis_runs;
DROP FUNCTION reply_run_contexts_expire();
DROP TRIGGER reply_analysis_runs_finished ON reply_analysis_runs;
DROP FUNCTION reply_run_finished();
DROP TABLE reply_run_contexts;
ALTER TABLE reply_analysis_runs DROP COLUMN has_context;
