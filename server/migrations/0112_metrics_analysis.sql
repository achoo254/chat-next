-- Metric boards (ADR 0036), the AI analyses written by the owner's tunelo
-- machine: one analysis per board, kind and period (a request of the owner
-- replaces it, so updated_at tells when it was last written), and whether
-- the machine found a number it could not match to the figures it read
-- (needs_review, shown as «cần xem»).
--
-- Expand-only: two columns with defaults and a unique index; no analysis was
-- written before this release, so the index finds no duplicate.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE metrics.analyses
	ADD COLUMN needs_review boolean NOT NULL DEFAULT false,
	ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX analyses_board_kind_period_key ON metrics.analyses (board_id, kind, period_start);

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops metric data: it fails while an analysis exists.
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM metrics.analyses) THEN
		RAISE EXCEPTION 'metrics: analyses exist; going down would drop when they were written and whether they need review';
	END IF;
END
$$;
-- +goose StatementEnd

DROP INDEX metrics.analyses_board_kind_period_key;
ALTER TABLE metrics.analyses DROP COLUMN updated_at, DROP COLUMN needs_review;
