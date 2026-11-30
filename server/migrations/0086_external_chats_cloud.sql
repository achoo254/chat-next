-- The owner's own storage conversation in the other app (Zalo's "My Documents"),
-- as the app itself names it. Such a chat is pinned once, when it is first known,
-- and is listed above the owner's other pinned chats; the owner may unpin it.
--
-- Expand-only: a column with a constant default (no table rewrite); the previous
-- binary never reads it.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE external_chats ADD COLUMN cloud boolean NOT NULL DEFAULT false;

-- +goose Down

ALTER TABLE external_chats DROP COLUMN cloud;
