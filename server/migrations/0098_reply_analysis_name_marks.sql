-- chat_reply_analyses.name_marks: the texts of result the owner reads hold
-- {{u:<id>}} marks, shown as the person's name of now (package namemarks);
-- false for a result to show as it is.
--
-- A constant default: the table is not rewritten. No row is changed.
-- Expand-only: the previous binary neither reads nor writes the column.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE chat_reply_analyses ADD COLUMN name_marks boolean NOT NULL DEFAULT false;

-- +goose Down

SET LOCAL lock_timeout = '5s';

ALTER TABLE chat_reply_analyses DROP COLUMN name_marks;
