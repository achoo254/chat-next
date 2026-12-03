-- Schema metrics holds the metric boards (ADR 0036, package metrics): a
-- user's boards, the sources each board reads (a chat, a file, a webhook or
-- numbers typed by hand), the fixed templates the server reads them with,
-- the metrics, the values read for each period, and the AI analyses and
-- suggestions that come back from the owner's tunelo machine.
--
-- Everything hangs off boards.owner_id: deleting a board deletes the rest of
-- it, and erasing an account deletes its boards (privacy.Erase through
-- metrics.EraseOwner). Only package metrics queries these tables.
--
-- raw_items keep references, never content: the message, file version or
-- webhook delivery a value was read from (external_ref) and a digest of it.
-- sources.secret_sealed is a webhook token sealed with package sealbox.
-- analyses.kb_document_id names a Knowledge Base document (UUID) without a
-- foreign key: nothing outside schema kb refers to it (ADR 0035).
--
-- Expand-only: a new schema and new tables that the previous binary never
-- reads; nothing in public refers to schema metrics.

-- +goose Up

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

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops metric data: it fails while any board exists.
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM metrics.boards) THEN
		RAISE EXCEPTION 'metrics: boards exist; going down would drop them';
	END IF;
END
$$;
-- +goose StatementEnd

DROP TABLE metrics.operations;
DROP TABLE metrics.suggestions;
DROP TABLE metrics.analyses;
DROP TABLE metrics.point_edits;
DROP TABLE metrics.points;
DROP TABLE metrics.metric_bindings;
DROP TABLE metrics.metrics;
DROP TABLE metrics.templates;
DROP TABLE metrics.raw_items;
DROP TABLE metrics.sources;
DROP TABLE metrics.boards;
-- Fails while schema metrics still has other objects.
DROP SCHEMA metrics;
