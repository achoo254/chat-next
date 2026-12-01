-- Whether the browser may show a stored PDF itself (checkPDF): safe, active
-- (it holds a script, an action that starts by itself or an embedded file)
-- or unknown (part of it could not be read). Set when the file is stored;
-- a PDF stored before this column is checked the first time it is opened,
-- and NULL until then shows it as unchecked.
--
-- Expand-only: a new column that the previous binary never reads.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE kb.files ADD COLUMN pdf_check text CHECK (pdf_check IN ('safe', 'active', 'unknown'));

-- +goose Down

SET LOCAL lock_timeout = '5s';

ALTER TABLE kb.files DROP COLUMN pdf_check;
