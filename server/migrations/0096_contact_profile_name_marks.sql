-- Who the AI fields of a contact profile name (package namemarks).
--
-- ai_name_marks: ai_summary holds {{u:<id>}} marks, shown as the person's
-- name of now; false for text to show as it is.
-- ai_name_refs: the people the summary and topics name, also without a mark
-- (an edit of the owner, a run without marks). Ids only. What names someone
-- the owner hides from AI is withheld from AI by it.
--
-- Constant defaults: the table is not rewritten. No row is changed.
-- Expand-only: the previous binary neither reads nor writes the columns.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE contact_profiles
	ADD COLUMN ai_name_marks boolean NOT NULL DEFAULT false,
	ADD COLUMN ai_name_refs bigint[] NOT NULL DEFAULT '{}';

-- +goose Down

SET LOCAL lock_timeout = '5s';

ALTER TABLE contact_profiles
	DROP COLUMN ai_name_refs,
	DROP COLUMN ai_name_marks;
