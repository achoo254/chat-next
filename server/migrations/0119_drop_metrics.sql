-- Metric boards are removed (ADR 0049): the owner found they did not help
-- their work. Schema metrics goes with every board, source, template,
-- metric, value, alert, analysis and suggestion in it, and the outbox
-- cursor of its reader. The AI analyses already kept as Knowledge
-- documents stay: they are the owner's notes.
--
-- Contract: nothing in the server reads or writes schema metrics. The data
-- was dumped on the server before this ran (metrics-retired-*.dump); going
-- down runs the Up steps of the migrations that made the schema again
-- (0105 to 0112, then 0115), which gives it back empty.

-- +goose Up

SET LOCAL lock_timeout = '5s';

DROP SCHEMA metrics CASCADE;
DELETE FROM outbox_cursors WHERE consumer = 'metrics';

-- +goose Down

-- As the Up of 0105_metrics_schema.sql.

SET LOCAL lock_timeout = '5s';

CREATE SCHEMA IF NOT EXISTS metrics;

CREATE TABLE metrics.boards (
	id bigserial PRIMARY KEY,
	owner_id bigint NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
	name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
	settings jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object'),
	paused boolean NOT NULL DEFAULT false,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX boards_owner_idx ON metrics.boards (owner_id, id);

CREATE TABLE metrics.sources (
	id bigserial PRIMARY KEY,
	board_id bigint NOT NULL REFERENCES metrics.boards (id) ON DELETE CASCADE,
	kind text NOT NULL CHECK (kind IN ('chat', 'file', 'webhook', 'manual')),
	name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
	config jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(config) = 'object'),
	secret_sealed bytea,
	status text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'silent')),
	last_item_at timestamptz,
	silence_after interval CHECK (silence_after > interval '0'),
	paused boolean NOT NULL DEFAULT false,
	created_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (id, board_id)
);
CREATE INDEX sources_board_idx ON metrics.sources (board_id);

-- Every item a source received, by reference only.
CREATE TABLE metrics.raw_items (
	id bigserial PRIMARY KEY,
	source_id bigint NOT NULL REFERENCES metrics.sources (id) ON DELETE CASCADE,
	external_ref text NOT NULL CHECK (char_length(external_ref) BETWEEN 1 AND 200),
	received_at timestamptz NOT NULL DEFAULT now(),
	digest bytea NOT NULL CHECK (octet_length(digest) = 32),
	status text NOT NULL CHECK (status IN ('read', 'unmatched', 'ignored', 'duplicate')),
	-- Why the item was not read: a code word, never the item's text.
	error text NOT NULL DEFAULT '' CHECK (char_length(error) <= 200),
	UNIQUE (source_id, external_ref)
);
CREATE INDEX raw_items_source_received_idx ON metrics.raw_items (source_id, received_at DESC);
CREATE INDEX raw_items_source_digest_idx ON metrics.raw_items (source_id, digest);

CREATE TABLE metrics.templates (
	id bigserial PRIMARY KEY,
	source_id bigint NOT NULL REFERENCES metrics.sources (id) ON DELETE CASCADE,
	kind text NOT NULL CHECK (kind IN ('text', 'sheet')),
	spec jsonb NOT NULL CHECK (jsonb_typeof(spec) = 'object'),
	version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
	created_from_item bigint REFERENCES metrics.raw_items (id) ON DELETE SET NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (id, source_id)
);
CREATE INDEX templates_source_idx ON metrics.templates (source_id);
CREATE INDEX templates_item_idx ON metrics.templates (created_from_item) WHERE created_from_item IS NOT NULL;

-- preferred_source_id is used by conflict_rule prefer_source; when that
-- source is gone the rule falls back to the latest value.
CREATE TABLE metrics.metrics (
	id bigserial PRIMARY KEY,
	board_id bigint NOT NULL REFERENCES metrics.boards (id) ON DELETE CASCADE,
	name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
	unit text NOT NULL DEFAULT '' CHECK (char_length(unit) <= 20),
	period text NOT NULL CHECK (period IN ('day', 'week', 'month', 'quarter', 'point')),
	conflict_rule text NOT NULL DEFAULT 'latest' CHECK (conflict_rule IN ('prefer_source', 'latest')),
	preferred_source_id bigint REFERENCES metrics.sources (id) ON DELETE SET NULL,
	target numeric,
	pinned boolean NOT NULL DEFAULT false,
	sort integer NOT NULL DEFAULT 0,
	created_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (board_id, name)
);
CREATE INDEX metrics_preferred_source_idx ON metrics.metrics (preferred_source_id) WHERE preferred_source_id IS NOT NULL;

-- Where a metric is read from: one field of one template per source. The
-- template must belong to that source.
CREATE TABLE metrics.metric_bindings (
	metric_id bigint NOT NULL REFERENCES metrics.metrics (id) ON DELETE CASCADE,
	source_id bigint NOT NULL REFERENCES metrics.sources (id) ON DELETE CASCADE,
	template_id bigint NOT NULL,
	field_key text NOT NULL CHECK (char_length(field_key) BETWEEN 1 AND 80),
	PRIMARY KEY (metric_id, source_id),
	FOREIGN KEY (template_id, source_id) REFERENCES metrics.templates (id, source_id) ON DELETE CASCADE
);
CREATE INDEX metric_bindings_source_idx ON metrics.metric_bindings (source_id);
CREATE INDEX metric_bindings_template_idx ON metrics.metric_bindings (template_id, source_id);

-- One value per metric, source and period.
CREATE TABLE metrics.points (
	id bigserial PRIMARY KEY,
	metric_id bigint NOT NULL REFERENCES metrics.metrics (id) ON DELETE CASCADE,
	source_id bigint NOT NULL REFERENCES metrics.sources (id) ON DELETE CASCADE,
	raw_item_id bigint REFERENCES metrics.raw_items (id) ON DELETE SET NULL,
	period_start timestamptz NOT NULL,
	value numeric NOT NULL,
	read_at timestamptz NOT NULL DEFAULT now(),
	manual boolean NOT NULL DEFAULT false,
	UNIQUE (metric_id, source_id, period_start)
);
CREATE INDEX points_metric_period_idx ON metrics.points (metric_id, period_start DESC);
CREATE INDEX points_source_idx ON metrics.points (source_id);
CREATE INDEX points_raw_item_idx ON metrics.points (raw_item_id) WHERE raw_item_id IS NOT NULL;

-- A value the owner corrected by hand.
CREATE TABLE metrics.point_edits (
	id bigserial PRIMARY KEY,
	point_id bigint NOT NULL REFERENCES metrics.points (id) ON DELETE CASCADE,
	old_value numeric NOT NULL,
	new_value numeric NOT NULL,
	edited_at timestamptz NOT NULL DEFAULT now(),
	edited_by bigint NOT NULL REFERENCES public.users (id) ON DELETE CASCADE
);
CREATE INDEX point_edits_point_idx ON metrics.point_edits (point_id, edited_at);
CREATE INDEX point_edits_by_idx ON metrics.point_edits (edited_by);

-- An AI analysis of a board, written by the owner's tunelo machine and
-- saved as a Knowledge Base document. sources_used lists source ids without
-- a foreign key: the analysis stays when a source is deleted.
CREATE TABLE metrics.analyses (
	id bigserial PRIMARY KEY,
	board_id bigint NOT NULL REFERENCES metrics.boards (id) ON DELETE CASCADE,
	kind text NOT NULL CHECK (kind IN ('week', 'month')),
	period_start date NOT NULL,
	kb_document_id uuid,
	sources_used bigint[] NOT NULL DEFAULT '{}',
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX analyses_board_period_idx ON metrics.analyses (board_id, period_start DESC);

CREATE TABLE metrics.suggestions (
	id bigserial PRIMARY KEY,
	analysis_id bigint NOT NULL REFERENCES metrics.analyses (id) ON DELETE CASCADE,
	text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 1000),
	status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'watching', 'dismissed')),
	status_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX suggestions_analysis_idx ON metrics.suggestions (analysis_id);

-- Operation ids of the owner's writes (one answer per op_id), kept 7 days.
CREATE TABLE metrics.operations (
	owner_id bigint NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
	op_id text NOT NULL CHECK (op_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
	kind text NOT NULL,
	request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
	result jsonb,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (owner_id, op_id)
);
CREATE INDEX operations_created_idx ON metrics.operations (owner_id, created_at);


-- As the Up of 0106_metrics_chat_source.sql.

SET LOCAL lock_timeout = '5s';

ALTER TABLE metrics.sources
	ADD COLUMN chat_id bigint,
	ADD COLUMN read_seq bigint NOT NULL DEFAULT 0 CHECK (read_seq >= 0),
	ADD COLUMN backfill_from timestamptz,
	ADD COLUMN reread boolean NOT NULL DEFAULT false,
	ADD COLUMN sync_error text NOT NULL DEFAULT '' CHECK (char_length(sync_error) <= 64),
	ADD CONSTRAINT sources_chat_has_chat CHECK (kind <> 'chat' OR chat_id IS NOT NULL);
CREATE INDEX sources_chat_idx ON metrics.sources (chat_id) WHERE chat_id IS NOT NULL;

ALTER TABLE metrics.raw_items
	ADD COLUMN chat_id bigint,
	ADD COLUMN seq bigint,
	ADD COLUMN edit_version integer NOT NULL DEFAULT 0,
	ADD COLUMN missing_anchors text[] NOT NULL DEFAULT '{}' CHECK (cardinality(missing_anchors) <= 50),
	ADD COLUMN origin_deleted_at timestamptz,
	ADD CONSTRAINT raw_items_message_both CHECK ((chat_id IS NULL) = (seq IS NULL));
CREATE INDEX raw_items_message_idx ON metrics.raw_items (chat_id, seq) WHERE chat_id IS NOT NULL;

ALTER TABLE metrics.point_edits
	ALTER COLUMN edited_by DROP NOT NULL,
	ADD COLUMN edited_by_source bigint REFERENCES metrics.sources (id) ON DELETE CASCADE,
	ADD CONSTRAINT point_edits_editor CHECK (edited_by IS NOT NULL OR edited_by_source IS NOT NULL);
CREATE INDEX point_edits_source_idx ON metrics.point_edits (edited_by_source) WHERE edited_by_source IS NOT NULL;


-- As the Up of 0107_metrics_catalog_alerts.sql.

SET LOCAL lock_timeout = '5s';

ALTER TABLE metrics.metrics
	ADD COLUMN aggregate text NOT NULL DEFAULT 'sum' CHECK (aggregate IN ('sum', 'last')),
	ADD COLUMN conflict_threshold numeric NOT NULL DEFAULT 0.5 CHECK (conflict_threshold >= 0 AND conflict_threshold <= 100),
	ADD COLUMN swing_threshold numeric NOT NULL DEFAULT 30 CHECK (swing_threshold > 0 AND swing_threshold <= 1000);

CREATE TABLE metrics.conflicts (
	metric_id bigint NOT NULL REFERENCES metrics.metrics (id) ON DELETE CASCADE,
	period_start timestamptz NOT NULL,
	-- (max - min) / the larger absolute value, in percent.
	spread numeric NOT NULL,
	source_ids bigint[] NOT NULL,
	detected_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (metric_id, period_start)
);

CREATE TABLE metrics.alerts (
	id bigserial PRIMARY KEY,
	board_id bigint NOT NULL REFERENCES metrics.boards (id) ON DELETE CASCADE,
	kind text NOT NULL CHECK (kind IN ('silence', 'swing', 'template_error')),
	source_id bigint REFERENCES metrics.sources (id) ON DELETE CASCADE,
	metric_id bigint REFERENCES metrics.metrics (id) ON DELETE CASCADE,
	period_start timestamptz,
	opened_at timestamptz NOT NULL DEFAULT now(),
	closed_at timestamptz,
	pushed_at timestamptz,
	CONSTRAINT alerts_subject CHECK (kind = 'swing' AND metric_id IS NOT NULL OR kind <> 'swing' AND source_id IS NOT NULL)
);
-- At most one open alert per reason.
CREATE UNIQUE INDEX alerts_open_idx ON metrics.alerts (board_id, kind, coalesce(source_id, 0), coalesce(metric_id, 0),
	coalesce(period_start, 'epoch'::timestamptz)) WHERE closed_at IS NULL;
CREATE INDEX alerts_board_idx ON metrics.alerts (board_id, opened_at DESC);
CREATE INDEX alerts_source_idx ON metrics.alerts (source_id) WHERE source_id IS NOT NULL;
CREATE INDEX alerts_metric_idx ON metrics.alerts (metric_id) WHERE metric_id IS NOT NULL;


-- As the Up of 0108_metrics_file_source.sql.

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


-- As the Up of 0109_metrics_webhook_manual.sql.

SET LOCAL lock_timeout = '5s';

ALTER TABLE metrics.sources
	ADD COLUMN webhook_id text UNIQUE CHECK (webhook_id ~ '^[a-z0-9]{12}$'),
	ADD COLUMN webhook_rotated_at timestamptz,
	ADD CONSTRAINT sources_webhook_has_id CHECK (kind <> 'webhook' OR webhook_id IS NOT NULL AND secret_sealed IS NOT NULL);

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


-- As the Up of 0110_metrics_fill_from.sql.

SET LOCAL lock_timeout = '5s';

ALTER TABLE metrics.metrics
	ADD COLUMN fill_from bigint REFERENCES metrics.metrics (id) ON DELETE SET NULL,
	ADD CONSTRAINT metrics_fill_from_other CHECK (fill_from <> id);
ALTER TABLE metrics.points ADD COLUMN derived boolean NOT NULL DEFAULT false;


-- As the Up of 0111_metrics_reconcile.sql.

SET LOCAL lock_timeout = '5s';

ALTER TABLE metrics.metrics
	ADD COLUMN gap_of bigint REFERENCES metrics.metrics (id) ON DELETE SET NULL,
	ADD CONSTRAINT metrics_gap_of_other CHECK (gap_of <> id);


-- As the Up of 0112_metrics_analysis.sql.

SET LOCAL lock_timeout = '5s';

ALTER TABLE metrics.analyses
	ADD COLUMN needs_review boolean NOT NULL DEFAULT false,
	ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX analyses_board_kind_period_key ON metrics.analyses (board_id, kind, period_start);


-- As the Up of 0115_metrics_chat_sources_only.sql.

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

