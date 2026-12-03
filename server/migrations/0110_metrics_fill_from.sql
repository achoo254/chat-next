-- Metric boards (ADR 0036): a daily summed metric can fill the days it has
-- no value for from a running total of the month (metrics.fill_from), as
-- that total minus the total before it. Such values are worked out, never
-- read (points.derived); they are rebuilt whenever either metric changes
-- and give way to a value read or typed for the same day.
--
-- Expand-only: a nullable column and a column with a default.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE metrics.metrics
	ADD COLUMN fill_from bigint REFERENCES metrics.metrics (id) ON DELETE SET NULL,
	ADD CONSTRAINT metrics_fill_from_other CHECK (fill_from <> id);
ALTER TABLE metrics.points ADD COLUMN derived boolean NOT NULL DEFAULT false;

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops a setting: it fails while a metric fills its days.
-- Worked-out values go, as they can be worked out again.
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM metrics.metrics WHERE fill_from IS NOT NULL) THEN
		RAISE EXCEPTION 'metrics: a metric fills its days from a running total; going down would drop that setting';
	END IF;
END
$$;
-- +goose StatementEnd
DELETE FROM metrics.points WHERE derived;
ALTER TABLE metrics.points DROP COLUMN derived;
ALTER TABLE metrics.metrics DROP COLUMN fill_from;
