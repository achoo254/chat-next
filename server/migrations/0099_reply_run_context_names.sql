-- What a run was handed of people's names, for its result. Temporary as the
-- rest of reply_run_contexts (0094): everything that removes a row removes
-- these with it, also by the previous binary.
--
-- name_marks, name_marks_key: the run reads and writes name marks, with this
-- key. It keeps marks and data apart and is no secret.
-- people: everyone whose name the run was handed. With name_marks, also the
-- only people its marks may stand for.
-- ref_people: the name_refs of every text it was handed, so a name copied
-- from one is still known. It allows no mark.
-- sent_items: [{"id", "user", "chat", "direction", "due", "hash"}] of the
-- items it was handed, hash being the SHA-256 of the text, to know one
-- copied back. Not anonymous; never logged.
--
-- Constant defaults: a row the previous binary writes stays valid, and has
-- none. Expand-only: the previous binary neither reads nor writes the
-- columns.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE reply_run_contexts
	ADD COLUMN name_marks boolean NOT NULL DEFAULT false,
	ADD COLUMN name_marks_key text NOT NULL DEFAULT '',
	ADD COLUMN people bigint[] NOT NULL DEFAULT '{}',
	ADD COLUMN ref_people bigint[] NOT NULL DEFAULT '{}',
	ADD COLUMN sent_items jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(sent_items) = 'array');

-- +goose Down

SET LOCAL lock_timeout = '5s';

ALTER TABLE reply_run_contexts
	DROP COLUMN sent_items,
	DROP COLUMN ref_people,
	DROP COLUMN people,
	DROP COLUMN name_marks_key,
	DROP COLUMN name_marks;
