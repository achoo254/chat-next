-- Who an open item names, what it was found in, and the claim of its
-- reminder.
--
-- name_marks, name_refs: as of contact_profiles (0096), for text.
-- visible_from_seq: the owner's chat_members.visible_from_seq when the item
-- was found; after they clear the history again, it is not handed to AI.
-- closed_at: when the item was closed; empty again when it is reopened, and
-- for items closed before this migration.
-- remind_batch, remind_claimed_at, remind_due_at: the reminder being sent.
-- The items of one message share remind_batch, and a message sent again for
-- the same batch is the first one. The claim only counts while
-- remind_due_at is still the item's due time.
--
-- Nullable columns and constant defaults: the table is not rewritten. No
-- row is changed. Expand-only: the previous binary neither reads nor writes
-- the columns; an item it puts off has a claim that no longer counts.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE contact_open_items
	ADD COLUMN name_marks boolean NOT NULL DEFAULT false,
	ADD COLUMN name_refs bigint[] NOT NULL DEFAULT '{}',
	ADD COLUMN visible_from_seq bigint,
	ADD COLUMN closed_at timestamptz,
	ADD COLUMN remind_batch bigint,
	ADD COLUMN remind_claimed_at timestamptz,
	ADD COLUMN remind_due_at timestamptz;

CREATE INDEX contact_open_items_remind_batch_idx ON contact_open_items (remind_batch) WHERE remind_batch IS NOT NULL;

CREATE SEQUENCE contact_open_items_remind_batch_seq AS bigint OWNED BY contact_open_items.remind_batch;

-- +goose Down

SET LOCAL lock_timeout = '5s';

ALTER TABLE contact_open_items
	DROP COLUMN remind_due_at,
	DROP COLUMN remind_claimed_at,
	DROP COLUMN remind_batch,
	DROP COLUMN closed_at,
	DROP COLUMN visible_from_seq,
	DROP COLUMN name_refs,
	DROP COLUMN name_marks;
