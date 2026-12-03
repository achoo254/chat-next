-- The webhook and manual sources of metric boards (ADR 0036, package
-- metrics).
--
-- sources: webhook_id is the public id in a webhook source's URL
-- (POST /hook/m/<webhook_id>/<token>); its token is sealed with package
-- sealbox in secret_sealed, so the owner can see the URL again, and a
-- rotation replaces it at once (the old token stops working).
-- webhook_dead_letters: requests a webhook source could not take (bad JSON,
-- too large), kept 30 days for the owner to see why; at most 16 KiB of the
-- body.
-- notes: a note the owner attached to a period (and a metric), with no
-- number, for the AI to read alongside the figures later.
-- entry_log: every value and note the owner typed or removed, one row each.
--
-- Expand-only: new tables and a nullable unique column.

-- +goose Up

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

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops metric data.
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM metrics.sources WHERE webhook_id IS NOT NULL) OR EXISTS (SELECT 1 FROM metrics.notes)
		OR EXISTS (SELECT 1 FROM metrics.entry_log) OR EXISTS (SELECT 1 FROM metrics.webhook_dead_letters) THEN
		RAISE EXCEPTION 'metrics: webhook sources, notes or entries exist; going down would drop them';
	END IF;
END
$$;
-- +goose StatementEnd

DROP TABLE metrics.entry_log;
DROP TABLE metrics.notes;
DROP TABLE metrics.webhook_dead_letters;
ALTER TABLE metrics.sources DROP CONSTRAINT sources_webhook_has_id, DROP COLUMN webhook_rotated_at, DROP COLUMN webhook_id;
