-- The second id some apps give a message (Zalo's client id). A delete made on a
-- phone may name the message only by it, so it is kept with the message: a copy
-- in memory is lost at each restart. Messages imported before this have none.
--
-- Expand-only: a column with a constant default (no table rewrite) and a partial
-- index that starts empty; the previous binary never reads them.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE external_messages ADD COLUMN external_client_id text NOT NULL DEFAULT '';
CREATE INDEX external_messages_client_idx ON external_messages (account_id, external_chat_id, external_client_id)
	WHERE external_client_id <> '';

-- +goose Down

DROP INDEX external_messages_client_idx;
ALTER TABLE external_messages DROP COLUMN external_client_id;
