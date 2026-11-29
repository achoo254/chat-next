-- Reports machines of an operator post into the operators' group
-- (PostOpsReport, package hooks, ops_report.go): the daily and weekly digest
-- of AI usage and plan usage warnings. Only the key of each report is kept,
-- never its text: one report per key (a digest per owner and period, a
-- warning per AI account, window and reset time), the reports of one
-- machine in the last 24 hours (at most 10), and which machine the owner
-- chose to send the digests. Rows older than 30 days are dropped; erasing
-- an account deletes them with its machines. Expand-only: a new table the
-- previous binary ignores.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE ops_reports (
	tenant_id text NOT NULL REFERENCES tenants (id),
	-- daily:<user id>:<day>, weekly:<user id>:<monday>, quota:<account>:<window>:<resets>.
	key text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 128),
	kind text NOT NULL CHECK (kind IN ('daily', 'weekly', 'quota')),
	user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	machine_id bigint NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
	-- A digest from the machine the owner chose.
	chosen boolean NOT NULL DEFAULT false,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (tenant_id, key)
);
CREATE INDEX ops_reports_machine_idx ON ops_reports (machine_id, created_at);
CREATE INDEX ops_reports_user_idx ON ops_reports (tenant_id, user_id, created_at) WHERE chosen;
CREATE INDEX ops_reports_created_idx ON ops_reports (created_at);

-- +goose Down

DROP TABLE ops_reports;
