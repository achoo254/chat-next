-- The Vietnamese of the architecture news: the reader machine has its AI
-- write a Vietnamese title and summary for each item and keeps the article's
-- own title here, sealed like the title (purpose "arch item original title").
-- NULL: the item is not translated yet (every item kept before this, and an
-- item whose first source sent its text again), so the machine translates it.
--
-- Expand-only: the previous binary never reads this column.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE kb.arch_items ADD COLUMN original_title_sealed bytea CHECK (octet_length(original_title_sealed) BETWEEN 1 AND 2048);
CREATE INDEX arch_items_owner_untranslated_idx ON kb.arch_items (owner_id, id DESC) WHERE original_title_sealed IS NULL;

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP INDEX kb.arch_items_owner_untranslated_idx;
ALTER TABLE kb.arch_items DROP COLUMN original_title_sealed;
