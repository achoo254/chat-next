-- Metric boards (ADR 0036): a metric can show how far a daily metric that
-- fills from a running total (0110) is from that total (metrics.gap_of):
-- on each day the total has a value, the daily values of the month so far
-- minus the total. Its values are worked out like filled days
-- (points.derived) and rebuilt whenever either metric changes.
--
-- Expand-only: a nullable column.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE metrics.metrics
	ADD COLUMN gap_of bigint REFERENCES metrics.metrics (id) ON DELETE SET NULL,
	ADD CONSTRAINT metrics_gap_of_other CHECK (gap_of <> id);

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops a setting: it fails while a metric shows a gap.
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM metrics.metrics WHERE gap_of IS NOT NULL) THEN
		RAISE EXCEPTION 'metrics: a metric shows the gap of another; going down would drop that setting';
	END IF;
END
$$;
-- +goose StatementEnd
ALTER TABLE metrics.metrics DROP COLUMN gap_of;
