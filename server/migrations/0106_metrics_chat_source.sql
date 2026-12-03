-- The chat source of metric boards (ADR 0036, package metrics).
--
-- sources: chat_id is the chat a chat source reads (no foreign key: a chat
-- that is gone leaves the source in error, its values stay); read_seq the
-- last message it went through; backfill_from the oldest message time it
-- reads; reread asks the reader to read again every message it kept a
-- reference to (after a template or binding changed); sync_error is a code
-- word, never message text.
--
-- raw_items: chat_id and seq name the message an item came from,
-- edit_version the version read (an edit is read again), missing_anchors the
-- template labels an unmatched message lacked, origin_deleted_at when the
-- message was deleted (its values stay, flagged).
--
-- point_edits: a value the reader changed because its message was edited
-- names the source (edited_by_source) instead of a person.
--
-- Expand-only: new nullable or defaulted columns and a relaxed NOT NULL; the
-- previous binary neither reads nor writes chat sources.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE metrics.sources
	ADD COLUMN chat_id bigint,
	ADD COLUMN read_seq bigint NOT NULL DEFAULT 0 CHECK (read_seq >= 0),
	ADD COLUMN backfill_from timestamptz,
	ADD COLUMN reread boolean NOT NULL DEFAULT false,
	ADD COLUMN sync_error text NOT NULL DEFAULT '' CHECK (char_length(sync_error) <= 64),
	ADD CONSTRAINT sources_chat_has_chat CHECK (kind <> 'chat' OR chat_id IS NOT NULL);
CREATE INDEX sources_chat_idx ON metrics.sources (chat_id) WHERE chat_id IS NOT NULL;

ALTER TABLE metrics.raw_items
	ADD COLUMN chat_id bigint,
	ADD COLUMN seq bigint,
	ADD COLUMN edit_version integer NOT NULL DEFAULT 0,
	ADD COLUMN missing_anchors text[] NOT NULL DEFAULT '{}' CHECK (cardinality(missing_anchors) <= 50),
	ADD COLUMN origin_deleted_at timestamptz,
	ADD CONSTRAINT raw_items_message_both CHECK ((chat_id IS NULL) = (seq IS NULL));
CREATE INDEX raw_items_message_idx ON metrics.raw_items (chat_id, seq) WHERE chat_id IS NOT NULL;

ALTER TABLE metrics.point_edits
	ALTER COLUMN edited_by DROP NOT NULL,
	ADD COLUMN edited_by_source bigint REFERENCES metrics.sources (id) ON DELETE CASCADE,
	ADD CONSTRAINT point_edits_editor CHECK (edited_by IS NOT NULL OR edited_by_source IS NOT NULL);
CREATE INDEX point_edits_source_idx ON metrics.point_edits (edited_by_source) WHERE edited_by_source IS NOT NULL;

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops metric data: it fails while a chat source, an item
-- read from a message or an edit made by a source exists.
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM metrics.sources WHERE chat_id IS NOT NULL)
		OR EXISTS (SELECT 1 FROM metrics.raw_items WHERE chat_id IS NOT NULL)
		OR EXISTS (SELECT 1 FROM metrics.point_edits WHERE edited_by_source IS NOT NULL) THEN
		RAISE EXCEPTION 'metrics: chat sources exist; going down would drop them';
	END IF;
END
$$;
-- +goose StatementEnd

ALTER TABLE metrics.point_edits
	DROP CONSTRAINT point_edits_editor,
	DROP COLUMN edited_by_source,
	ALTER COLUMN edited_by SET NOT NULL;

ALTER TABLE metrics.raw_items
	DROP CONSTRAINT raw_items_message_both,
	DROP COLUMN origin_deleted_at,
	DROP COLUMN missing_anchors,
	DROP COLUMN edit_version,
	DROP COLUMN seq,
	DROP COLUMN chat_id;

ALTER TABLE metrics.sources
	DROP CONSTRAINT sources_chat_has_chat,
	DROP COLUMN sync_error,
	DROP COLUMN reread,
	DROP COLUMN backfill_from,
	DROP COLUMN read_seq,
	DROP COLUMN chat_id;
