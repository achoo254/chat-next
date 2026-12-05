-- The accounts whose intelligence sources are settled on the server (ADR
-- 0041): the owner changed the list or the reader there, or a machine handed
-- its former local list over. From then on a machine's old local list is
-- never taken again, so a list the owner emptied stays empty and no machine
-- becomes the reader by it. Deleted with the account (DeleteAccount).
--
-- Expand-only: the previous binary never reads this table.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.intel_sources_settled (
	owner_id   bigint PRIMARY KEY,
	settled_at timestamptz NOT NULL
);

-- Accounts that already have sources or a reader are settled.
INSERT INTO kb.intel_sources_settled (owner_id, settled_at)
	SELECT owner_id, now() FROM kb.intel_sources UNION SELECT owner_id, now() FROM kb.intel_reader
	ON CONFLICT DO NOTHING;

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb.intel_sources_settled;
