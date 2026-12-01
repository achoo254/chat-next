-- Stored files of the knowledge base (ADR 0035), second step.
--
-- upload_id is the storage upload a pending file is written through, so the
-- cleanup of a write cut short can abort it; it is cleared once the file is
-- ready.
--
-- article_images maps the address an imported article used for an image
-- (such as /content-img/x.png) to the stored file, per document. The
-- imported Markdown is never rewritten (its hash must keep matching): the
-- address is swapped for the file when the document is shown, and the image
-- is read under the rule of its document. Each document has its own copy of
-- an image, so a file never outlives its document.
--
-- Expand-only: a new column and a new table that the previous binary never
-- reads.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE kb.files ADD COLUMN upload_id text;

CREATE TABLE kb.article_images (
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	legacy_path text NOT NULL CHECK (char_length(legacy_path) <= 512 AND legacy_path ~ '^/[^\s"''()<>]+$'),
	file_id uuid NOT NULL UNIQUE REFERENCES kb.files (id),
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (document_id, legacy_path)
);
CREATE INDEX article_images_path_idx ON kb.article_images (legacy_path);

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb.article_images;
ALTER TABLE kb.files DROP COLUMN upload_id;
