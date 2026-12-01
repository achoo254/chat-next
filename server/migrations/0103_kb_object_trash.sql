-- Stored objects of the Knowledge Base waiting to be deleted (ADR 0035).
-- Deleting a knowledge base file removes its row and queues its object key
-- here in the same transaction; package kb deletes the object later, only
-- through media.WhileRemovalAllowed (never while a backup holds the removal
-- lock), and only when no knowledge base file uses the key any more (a
-- restore of schema kb alone can bring such a row back).
--
-- The queue stays in public on purpose: a restore of schema kb alone keeps
-- it, so no object is forgotten. upload_id is the storage upload of a file
-- whose write was cut short, aborted with it.
--
-- Expand-only: a new table that the previous binary never reads.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb_object_trash (
	object_key text PRIMARY KEY CHECK (object_key ~ '^kb/[A-Za-z0-9_-][A-Za-z0-9._-]{1,80}$'),
	tenant_id text NOT NULL REFERENCES tenants (id),
	upload_id text,
	enqueued_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX kb_object_trash_tenant_idx ON kb_object_trash (tenant_id, enqueued_at);

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb_object_trash;
