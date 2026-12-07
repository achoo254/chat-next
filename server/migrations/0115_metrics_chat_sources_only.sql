-- Metric boards read chat groups only (ADR 0044): the file, webhook and
-- typed-in (manual) sources go, with everything that served only them.
--
-- Data: every source of kind file, webhook or manual is deleted. Its raw
-- items, templates, bindings, values (and their edits), alerts, file
-- versions, webhook dead letters, notes and entry log rows go with it
-- (foreign keys cascade); a metric that preferred it falls back to the
-- latest value (preferred_source_id is set null). The chat sources of the
-- boards that lose a source read their messages again, which rebuilds the
-- days a metric fills from a running total; the conflicts of the metrics
-- that lose values are worked out again here, as package metrics does.
--
-- Schema: the tables file_versions, webhook_dead_letters, notes and
-- entry_log go, so do the columns that only those kinds used
-- (sources.webhook_id, webhook_rotated_at and secret_sealed,
-- raw_items.file_version_id and cells); sources.kind allows chat only and
-- templates.kind text only. The files a file version kept in public.files
-- are no longer referenced, and the media collector deletes them like any
-- unreferenced file (honouring the backup lock, ADR 0035).
--
-- Contract: the previous binary reads these tables and columns, so it does
-- not run on this schema. Values typed by hand on a chat source
-- (points.manual, point_edits) stay.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TEMPORARY TABLE removed_sources ON COMMIT DROP AS
	SELECT id, board_id FROM metrics.sources WHERE kind <> 'chat';
CREATE TEMPORARY TABLE touched_metrics ON COMMIT DROP AS
	SELECT DISTINCT metric_id FROM metrics.points WHERE source_id IN (SELECT id FROM removed_sources);

UPDATE metrics.sources SET reread = true
WHERE kind = 'chat' AND board_id IN (SELECT board_id FROM removed_sources);

DELETE FROM metrics.sources WHERE id IN (SELECT id FROM removed_sources);

-- As metrics.refreshConflicts, for every period of the touched metrics.
DELETE FROM metrics.conflicts WHERE metric_id IN (SELECT metric_id FROM touched_metrics);
INSERT INTO metrics.conflicts (metric_id, period_start, spread, source_ids)
SELECT p.metric_id, p.period_start,
	(max(p.value) - min(p.value)) / greatest(abs(max(p.value)), abs(min(p.value))) * 100,
	array_agg(DISTINCT p.source_id ORDER BY p.source_id)
FROM metrics.points p JOIN metrics.metrics m ON m.id = p.metric_id
WHERE p.metric_id IN (SELECT metric_id FROM touched_metrics)
GROUP BY p.metric_id, p.period_start, m.conflict_threshold
HAVING count(DISTINCT p.source_id) > 1 AND greatest(abs(max(p.value)), abs(min(p.value))) > 0
	AND (max(p.value) - min(p.value)) / greatest(abs(max(p.value)), abs(min(p.value))) * 100 > m.conflict_threshold;

DROP TABLE metrics.entry_log;
DROP TABLE metrics.notes;
DROP TABLE metrics.webhook_dead_letters;
ALTER TABLE metrics.raw_items DROP COLUMN cells, DROP COLUMN file_version_id;
DROP TABLE metrics.file_versions;

ALTER TABLE metrics.sources
	DROP CONSTRAINT sources_webhook_has_id,
	DROP COLUMN webhook_rotated_at,
	DROP COLUMN webhook_id,
	DROP COLUMN secret_sealed,
	DROP CONSTRAINT sources_kind_check,
	ADD CONSTRAINT sources_kind_check CHECK (kind = 'chat');

DELETE FROM metrics.templates WHERE kind <> 'text';
ALTER TABLE metrics.templates DROP CONSTRAINT templates_kind_check,
	ADD CONSTRAINT templates_kind_check CHECK (kind = 'text');

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- The schema comes back as 0108 and 0109 left it, empty: the sources, files,
-- notes and entries deleted going up are not restored (they live only in
-- the export taken before this release).

ALTER TABLE metrics.templates DROP CONSTRAINT templates_kind_check,
	ADD CONSTRAINT templates_kind_check CHECK (kind IN ('text', 'sheet', 'keys'));

ALTER TABLE metrics.sources
	DROP CONSTRAINT sources_kind_check,
	ADD CONSTRAINT sources_kind_check CHECK (kind IN ('chat', 'file', 'webhook', 'manual')),
	ADD COLUMN secret_sealed bytea,
	ADD COLUMN webhook_id text UNIQUE CHECK (webhook_id ~ '^[a-z0-9]{12}$'),
	ADD COLUMN webhook_rotated_at timestamptz,
	ADD CONSTRAINT sources_webhook_has_id CHECK (kind <> 'webhook' OR webhook_id IS NOT NULL AND secret_sealed IS NOT NULL);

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

ALTER TABLE metrics.raw_items
	ADD COLUMN file_version_id bigint REFERENCES metrics.file_versions (id) ON DELETE SET NULL,
	ADD COLUMN cells text[] NOT NULL DEFAULT '{}' CHECK (cardinality(cells) <= 500);
CREATE INDEX raw_items_file_version_idx ON metrics.raw_items (file_version_id) WHERE file_version_id IS NOT NULL;

CREATE TABLE metrics.webhook_dead_letters (
	id bigserial PRIMARY KEY,
	source_id bigint NOT NULL REFERENCES metrics.sources (id) ON DELETE CASCADE,
	received_at timestamptz NOT NULL DEFAULT now(),
	status integer NOT NULL,
	reason text NOT NULL CHECK (char_length(reason) <= 64),
	detail text NOT NULL DEFAULT '' CHECK (char_length(detail) <= 300),
	content_type text NOT NULL DEFAULT '' CHECK (char_length(content_type) <= 200),
	body bytea NOT NULL DEFAULT '' CHECK (octet_length(body) <= 16384),
	truncated boolean NOT NULL DEFAULT false
);
CREATE INDEX webhook_dead_letters_source_idx ON metrics.webhook_dead_letters (source_id, received_at DESC);
CREATE INDEX webhook_dead_letters_received_idx ON metrics.webhook_dead_letters (received_at);

CREATE TABLE metrics.notes (
	id bigserial PRIMARY KEY,
	source_id bigint NOT NULL REFERENCES metrics.sources (id) ON DELETE CASCADE,
	metric_id bigint REFERENCES metrics.metrics (id) ON DELETE SET NULL,
	period_start timestamptz NOT NULL,
	text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 2000),
	created_at timestamptz NOT NULL DEFAULT now(),
	created_by bigint NOT NULL REFERENCES public.users (id) ON DELETE CASCADE
);
CREATE INDEX notes_source_idx ON metrics.notes (source_id, period_start DESC);
CREATE INDEX notes_metric_idx ON metrics.notes (metric_id) WHERE metric_id IS NOT NULL;
CREATE INDEX notes_created_by_idx ON metrics.notes (created_by);

CREATE TABLE metrics.entry_log (
	id bigserial PRIMARY KEY,
	source_id bigint NOT NULL REFERENCES metrics.sources (id) ON DELETE CASCADE,
	metric_id bigint REFERENCES metrics.metrics (id) ON DELETE SET NULL,
	period_start timestamptz NOT NULL,
	kind text NOT NULL CHECK (kind IN ('value', 'note', 'note_deleted')),
	value numeric,
	-- The note an entry is about (no foreign key: a deleted note keeps its log).
	note_id bigint,
	at timestamptz NOT NULL DEFAULT now(),
	by_user bigint NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
	CONSTRAINT entry_log_shape CHECK (kind = 'value' AND value IS NOT NULL OR kind <> 'value' AND note_id IS NOT NULL)
);
CREATE INDEX entry_log_source_idx ON metrics.entry_log (source_id, at DESC);
CREATE INDEX entry_log_metric_idx ON metrics.entry_log (metric_id) WHERE metric_id IS NOT NULL;
CREATE INDEX entry_log_by_idx ON metrics.entry_log (by_user);
