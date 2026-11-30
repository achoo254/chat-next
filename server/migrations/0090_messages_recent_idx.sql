-- Recent messages by date, for the Contacts suggestions that count who wrote
-- the most in the last 30 days: without it every message of every partition
-- is read. The included columns let the count skip the table rows.
--
-- Expand-only: a new index; the previous binary works with or without it.
-- Building it locks message writes for as long as it takes (under a second at
-- the current size).

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE INDEX messages_recent_idx ON messages (date) INCLUDE (chat_id, seq, from_id) WHERE deleted_at IS NULL;

-- +goose Down

DROP INDEX messages_recent_idx;
