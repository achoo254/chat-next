-- The other app's own id of a poll (bridge Poll.Ref), for an app whose polls are not
-- named by their message: a Zalo poll has a poll id apart from its message id, which
-- votes, closing and reading the results need. Empty for polls of Chat and of apps
-- that name a poll by its message (Telegram).
--
-- Expand-only: a column with a constant default (no table rewrite); the previous
-- binary never reads it.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE message_polls ADD COLUMN external_ref text NOT NULL DEFAULT '';

-- +goose Down

ALTER TABLE message_polls DROP COLUMN external_ref;
