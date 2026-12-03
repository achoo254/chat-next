-- The metrics catalogue, conflicts between sources and alerts of metric
-- boards (ADR 0036, package metrics).
--
-- metrics: aggregate is how a day (or point) metric rolls up into weeks,
-- months and quarters (sum, or the last value); conflict_threshold the
-- spread between two sources, in percent, above which a period is a
-- conflict; swing_threshold the change from the period before, in percent,
-- that raises a swing alert.
--
-- conflicts: one row per metric and period where sources disagree beyond
-- the metric's threshold, kept in step with points by package metrics.
--
-- alerts: one row per alert; an open alert has no closed_at and is closed
-- when its reason is gone. kind silence (a source quiet for longer than its
-- silence_after, or twice the median gap between its items), swing (a
-- metric moved more than its swing_threshold) or template_error (a source's
-- latest messages stopped matching its templates). pushed_at is when the
-- owner was notified (boards.settings alert_push false turns that off).
--
-- Expand-only: new columns with defaults and new tables that the previous
-- binary never reads.

-- +goose Up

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

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops metric data: it fails while an alert, a conflict
-- or a metric with settings other than the defaults exists.
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM metrics.alerts) OR EXISTS (SELECT 1 FROM metrics.conflicts)
		OR EXISTS (SELECT 1 FROM metrics.metrics WHERE aggregate <> 'sum' OR conflict_threshold <> 0.5 OR swing_threshold <> 30) THEN
		RAISE EXCEPTION 'metrics: alerts, conflicts or metric settings exist; going down would drop them';
	END IF;
END
$$;
-- +goose StatementEnd

DROP TABLE metrics.alerts;
DROP TABLE metrics.conflicts;
ALTER TABLE metrics.metrics DROP COLUMN swing_threshold, DROP COLUMN conflict_threshold, DROP COLUMN aggregate;
