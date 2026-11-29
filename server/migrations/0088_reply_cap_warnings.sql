-- Reply assistant cap warnings: one row per warning the owner got in their
-- chat with the assistant (80% or 100% of the daily cap or of the strong
-- model's cap, per Asia/Saigon day), so each is sent once a day even across
-- restarts and cap changes. Rows older than yesterday are pruned by the
-- server; erasing an account removes them with its runs.
--
-- Expand-only: a new table; the previous binary neither reads nor writes it.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE reply_cap_warnings (
	owner_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	day date NOT NULL,
	cap text NOT NULL CHECK (cap IN ('daily', 'opus')),
	percent smallint NOT NULL CHECK (percent IN (80, 100)),
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (owner_id, day, cap, percent)
);
CREATE INDEX reply_cap_warnings_day_idx ON reply_cap_warnings (day);

-- +goose StatementBegin
CREATE FUNCTION reply_cap_warnings_user_erased() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM reply_cap_warnings WHERE owner_id = NEW.id;
	RETURN NULL;
END
$$;
-- +goose StatementEnd

CREATE TRIGGER users_erased_reply_cap_warnings AFTER UPDATE OF deleted_at ON users
	FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
	EXECUTE FUNCTION reply_cap_warnings_user_erased();

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TRIGGER users_erased_reply_cap_warnings ON users;
DROP FUNCTION reply_cap_warnings_user_erased();
DROP TABLE reply_cap_warnings;
