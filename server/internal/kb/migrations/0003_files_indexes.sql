-- Indexes of the knowledge base files: the owner's ready files by content
-- (the same file uploaded again is shown to its owner, never merged) and
-- the pending ones by age (the cleanup of writes cut short).
--
-- No transaction: built CONCURRENTLY, so writes to the table never wait. A
-- build that failed half way leaves an invalid index: it is dropped first,
-- and each step can run again.
--
-- Expand-only: the previous binary does not depend on them.

-- +goose NO TRANSACTION

-- +goose Up

SET lock_timeout = '5s';

DROP INDEX CONCURRENTLY IF EXISTS kb.files_owner_sha256_idx;
CREATE INDEX CONCURRENTLY files_owner_sha256_idx ON kb.files (owner_id, sha256) WHERE state = 'ready';

DROP INDEX CONCURRENTLY IF EXISTS kb.files_pending_idx;
CREATE INDEX CONCURRENTLY files_pending_idx ON kb.files (tenant_id, created_at) WHERE state = 'pending';

RESET lock_timeout;

-- +goose Down

SET lock_timeout = '5s';

DROP INDEX CONCURRENTLY IF EXISTS kb.files_pending_idx;
DROP INDEX CONCURRENTLY IF EXISTS kb.files_owner_sha256_idx;

RESET lock_timeout;
