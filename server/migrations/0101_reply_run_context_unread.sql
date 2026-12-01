-- What a run was given to read, for its result: through_seq is the newest
-- message, unread_after_seq and unread_before_seq what will be left unread
-- once it is done (0100). Temporary as the rest of reply_run_contexts
-- (0094).
--
-- through_seq is NULL in a row of the previous binary: nothing is known of
-- what its run read, so none of it counts as read. Expand-only: the previous
-- binary neither reads nor writes the columns.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE reply_run_contexts
	ADD COLUMN through_seq bigint,
	ADD COLUMN unread_after_seq bigint NOT NULL DEFAULT 0,
	ADD COLUMN unread_before_seq bigint NOT NULL DEFAULT 0;

-- +goose Down

SET LOCAL lock_timeout = '5s';

ALTER TABLE reply_run_contexts
	DROP COLUMN unread_before_seq,
	DROP COLUMN unread_after_seq,
	DROP COLUMN through_seq;
