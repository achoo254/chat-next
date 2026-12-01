-- What the analyses of a chat have not read (package replyassist).
--
-- A run reads a bounded number of messages. When more came since the
-- earlier analysis, it reads the newest, and the messages after
-- unread_after_seq and before unread_before_seq are not all read by any
-- analysis up to this one: later runs read on there. 0 and 0: none.
--
-- Constant defaults: an earlier row leaves nothing unread, as it always
-- said. Expand-only: the previous binary neither reads nor writes the
-- columns. 0101 is apart, so that no transaction locks both tables while a
-- run locks them too.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE chat_reply_analyses
	ADD COLUMN unread_after_seq bigint NOT NULL DEFAULT 0,
	ADD COLUMN unread_before_seq bigint NOT NULL DEFAULT 0;

-- +goose Down

SET LOCAL lock_timeout = '5s';

ALTER TABLE chat_reply_analyses
	DROP COLUMN unread_before_seq,
	DROP COLUMN unread_after_seq;
