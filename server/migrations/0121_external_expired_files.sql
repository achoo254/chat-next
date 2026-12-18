-- Chat keeps the files it copied from a synced app (Telegram, Zalo) for seven
-- days only (ADR 0052). The bridge then takes the file off the message, which
-- keeps the label the bridge already uses when the owner's storage is full
-- ("[Ảnh]\ncaption", "[Tệp: a.pdf]"), and the unreferenced-file collector
-- deletes the object. A row here records that the message's file was dropped
-- because of its age, not because the storage was full: the automatic restore
-- of labels skips it, so it is not downloaded again at the next start.
--
-- A Telegram message can get its file back when its owner asks
-- (restore_requested_at, taken by the account's sync); the row goes when the
-- file is back. A Zalo message cannot (Chat keeps no link to a Zalo file).
--
-- kind is the bridge's media kind (photo, video, gif, sticker, voice, audio,
-- document) and file_name the name of the file that was dropped: what a
-- restore needs to store the file again as it was.
--
-- Expand-only: one new table; the previous binary ignores it.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE external_expired_files (
	chat_id bigint NOT NULL,
	seq bigint NOT NULL,
	account_id bigint NOT NULL REFERENCES external_accounts (id) ON DELETE CASCADE,
	kind text NOT NULL CHECK (kind ~ '^[a-z]{1,16}$'),
	file_name text NOT NULL DEFAULT '' CHECK (octet_length(file_name) <= 1024),
	expired_at timestamptz NOT NULL DEFAULT now(),
	restore_requested_at timestamptz,
	PRIMARY KEY (chat_id, seq)
);
-- What an account's sync looks for each turn.
CREATE INDEX external_expired_files_requested_idx ON external_expired_files (account_id, restore_requested_at)
	WHERE restore_requested_at IS NOT NULL;

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE external_expired_files;
