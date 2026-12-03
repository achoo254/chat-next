-- How a connected account appears in the other app (its display name and username),
-- read by the bridge each time the account connects, so the owner's connection settings
-- name each account. Empty until the first read.
--
-- Expand-only: new columns with defaults that the previous binary never reads.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE external_accounts
	ADD COLUMN display_name text NOT NULL DEFAULT '' CHECK (char_length(display_name) <= 128),
	ADD COLUMN username text NOT NULL DEFAULT '' CHECK (char_length(username) <= 64);

-- +goose Down

SET LOCAL lock_timeout = '5s';

ALTER TABLE external_accounts DROP COLUMN username, DROP COLUMN display_name;
