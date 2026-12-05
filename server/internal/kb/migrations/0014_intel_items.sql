-- The security news (ADR 0037, 0039; in the Knowledge Base since ADR 0040):
-- what the owner's own tunelo machine read in the owner's Telegram groups
-- and judged relevant, handed over through kb_intel_add_items. The server
-- decides the band itself. Read and changed by its owner only; deleted with
-- the account (DeleteAccount).
--
-- text_sealed is the cleaned, defanged text of strangers' messages, sealed
-- with package sealbox (purpose "intel item text", bound to the owner and the
-- item key); the rest is metadata. No chat id or group name is kept.
--
-- Expand-only: the previous binary never reads this table.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.intel_items (
	id            bigserial PRIMARY KEY,
	owner_id      bigint NOT NULL,
	-- The machine's id of the item: sending it again updates the row.
	item_key      text NOT NULL CHECK (char_length(item_key) BETWEEN 8 AND 64),
	category      text NOT NULL CHECK (category IN ('own', 'trend')),
	band          text NOT NULL CHECK (band IN ('hot', 'digest')),
	trust         text NOT NULL CHECK (trust IN ('unverified', 'sourced')),
	score         smallint NOT NULL CHECK (score BETWEEN 0 AND 100),
	text_sealed   bytea NOT NULL CHECK (octet_length(text_sealed) BETWEEN 1 AND 8192),
	cves          text[] NOT NULL DEFAULT '{}' CHECK (cardinality(cves) <= 10),
	entities      text[] NOT NULL DEFAULT '{}' CHECK (cardinality(entities) <= 20),
	link_hosts    text[] NOT NULL DEFAULT '{}' CHECK (cardinality(link_hosts) <= 10),
	chat_count    smallint NOT NULL DEFAULT 1 CHECK (chat_count BETWEEN 1 AND 100),
	first_seen_at timestamptz NOT NULL,
	last_seen_at  timestamptz NOT NULL,
	read_at       timestamptz,
	notified_at   timestamptz,
	created_at    timestamptz NOT NULL DEFAULT now(),
	UNIQUE (owner_id, item_key),
	-- An unverified item is never hot.
	CHECK (band <> 'hot' OR trust = 'sourced'),
	CHECK (first_seen_at <= last_seen_at)
);
CREATE INDEX intel_items_owner_last_seen_idx ON kb.intel_items (owner_id, last_seen_at DESC);
CREATE INDEX intel_items_owner_unread_hot_idx ON kb.intel_items (owner_id) WHERE band = 'hot' AND read_at IS NULL;
CREATE INDEX intel_items_last_seen_idx ON kb.intel_items (last_seen_at);

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops security news: it fails while any item exists.
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM kb.intel_items) THEN
		RAISE EXCEPTION 'kb: security news exists; going down would drop it';
	END IF;
END
$$;
-- +goose StatementEnd

DROP TABLE kb.intel_items;
