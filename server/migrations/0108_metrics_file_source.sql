-- The file source of metric boards (ADR 0036, package metrics): Excel or
-- CSV files the owner uploads through Chat's file store (files), each
-- upload a new version of its source. The newest versions are kept
-- (metrics.MaxFileVersions); an older version's row goes and the media
-- lifecycle then collects its file, which nothing else references.
--
-- templates: kind sheet reads fixed cells or a table found by its header
-- row (spec, package metrics/sheet); kind keys names the values a webhook
-- sends as JSON (0109 uses it).
-- raw_items: file_version_id and cells name the version and the cells a
-- value was read from («Xem gốc» highlights them): references, never the
-- file's content.
--
-- Expand-only: a new table, new nullable columns and a check constraint
-- that allows more values; the previous binary neither reads nor writes
-- them.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE metrics.file_versions (
	id bigserial PRIMARY KEY,
	source_id bigint NOT NULL REFERENCES metrics.sources (id) ON DELETE CASCADE,
	file_id bigint NOT NULL REFERENCES public.files (id) ON DELETE CASCADE,
	file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
	sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
	size bigint NOT NULL CHECK (size > 0),
	uploaded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX file_versions_source_idx ON metrics.file_versions (source_id, id DESC);
CREATE INDEX file_versions_file_idx ON metrics.file_versions (file_id);

ALTER TABLE metrics.templates DROP CONSTRAINT templates_kind_check,
	ADD CONSTRAINT templates_kind_check CHECK (kind IN ('text', 'sheet', 'keys'));

ALTER TABLE metrics.raw_items
	ADD COLUMN file_version_id bigint REFERENCES metrics.file_versions (id) ON DELETE SET NULL,
	ADD COLUMN cells text[] NOT NULL DEFAULT '{}' CHECK (cardinality(cells) <= 500);
CREATE INDEX raw_items_file_version_idx ON metrics.raw_items (file_version_id) WHERE file_version_id IS NOT NULL;

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops metric data: it fails while a file version or a
-- template of a new kind exists.
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM metrics.file_versions) OR EXISTS (SELECT 1 FROM metrics.templates WHERE kind = 'keys') THEN
		RAISE EXCEPTION 'metrics: file versions or key templates exist; going down would drop them';
	END IF;
END
$$;
-- +goose StatementEnd

ALTER TABLE metrics.raw_items DROP COLUMN cells, DROP COLUMN file_version_id;
ALTER TABLE metrics.templates DROP CONSTRAINT templates_kind_check,
	ADD CONSTRAINT templates_kind_check CHECK (kind IN ('text', 'sheet'));
DROP TABLE metrics.file_versions;
