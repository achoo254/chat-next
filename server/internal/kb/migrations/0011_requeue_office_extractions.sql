-- Office files whose text extraction failed as corrupt with a parse error:
-- the rewrite that drops hidden content (extract_office.go) wrote the line
-- break after the XML declaration as a character reference outside the root
-- element, and Tika refused the package. That is fixed; these files go back
-- in the queue once, as new (a file the fixed rewrite still cannot read
-- fails again the same way).
--
-- Data only: the previous binary reads queued rows as before.

-- +goose Up

SET LOCAL lock_timeout = '5s';

UPDATE kb.extractions e SET state = 'queued', status = NULL, missing = '{}', text = NULL, attempts = 0,
	not_before = now(), started_at = NULL, finished_at = NULL
FROM kb.files f
WHERE f.id = e.file_id AND e.state = 'failed' AND e.status = 'corrupt' AND 'parse-error' = ANY (e.missing)
	AND f.mime IN ('application/vnd.openxmlformats-officedocument.wordprocessingml.document',
		'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
		'application/vnd.openxmlformats-officedocument.presentationml.presentation');

-- +goose Down

-- Nothing to undo: a requeued file is extracted again or fails again.
SELECT 1;
