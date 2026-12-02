-- The undo of a memory review (ADR 0035): one token takes back a whole
-- batch of changes the user approved, over several topics. Each topic of
-- the batch has its own row, all with batch_hash (the SHA-256 of the
-- token); a row's token_hash is derived from the token and its topic, so
-- the token alone never matches one row as a remember's undo would.
-- review: the batch wrote previous_version → written_version of the topic;
-- review-trash: it put the topic, at written_version, in the trash.
-- batch_size is the number of rows of the batch: one fewer (a topic deleted
-- for good since, its row with it) makes the whole undo refuse.
--
-- Expand-only: the previous binary never writes these actions and never
-- finds these rows by a token (its lookup is token_hash only).

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE kb.memory_undos ADD COLUMN batch_hash text CHECK (batch_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE kb.memory_undos ADD COLUMN batch_size integer CHECK (batch_size > 0);
ALTER TABLE kb.memory_undos DROP CONSTRAINT memory_undos_action_check;
ALTER TABLE kb.memory_undos ADD CONSTRAINT memory_undos_action_check
	CHECK (action IN ('created', 'appended', 'review', 'review-trash'));
ALTER TABLE kb.memory_undos ADD CONSTRAINT memory_undos_batch_check
	CHECK ((batch_hash IS NULL) = (action IN ('created', 'appended')) AND (batch_hash IS NULL) = (batch_size IS NULL));
CREATE INDEX memory_undos_batch_idx ON kb.memory_undos (batch_hash) WHERE batch_hash IS NOT NULL;

-- +goose Down

SET LOCAL lock_timeout = '5s';

DELETE FROM kb.memory_undos WHERE batch_hash IS NOT NULL;
DROP INDEX kb.memory_undos_batch_idx;
ALTER TABLE kb.memory_undos DROP CONSTRAINT memory_undos_batch_check;
ALTER TABLE kb.memory_undos DROP CONSTRAINT memory_undos_action_check;
ALTER TABLE kb.memory_undos ADD CONSTRAINT memory_undos_action_check CHECK (action IN ('created', 'appended'));
ALTER TABLE kb.memory_undos DROP COLUMN batch_size;
ALTER TABLE kb.memory_undos DROP COLUMN batch_hash;
