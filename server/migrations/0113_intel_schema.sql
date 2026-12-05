-- Schema intel holds the security news the owner's tunelo machine read in the
-- owner's Telegram groups and judged relevant (ADR 0037, 0039; kept in Chat
-- since ADR 0040, package intel). The machine hands items over through the
-- MCP tool intel_add_items; the server checks the thresholds again and
-- decides the band itself.
--
-- Everything hangs off items.owner_id: erasing an account deletes its items
-- (privacy.Erase through intel.EraseOwner). Only package intel queries this
-- table; nothing in public refers to schema intel.
--
-- text_sealed is the cleaned, defanged text of strangers' messages, sealed
-- with package sealbox (purpose "intel item text", bound to the owner and the
-- item key): Chat has no other column encryption, and this text is the one
-- part of an item that can carry what strangers wrote. The rest is metadata.
--
-- Expand-only: a new schema and a new table that the previous binary never
-- reads.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE SCHEMA IF NOT EXISTS intel;

CREATE TABLE intel.items (
	id bigserial PRIMARY KEY,
	owner_id bigint NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
	-- The machine's id of the item: sending it again updates the row.
	item_key text NOT NULL CHECK (char_length(item_key) BETWEEN 8 AND 64),
	category text NOT NULL CHECK (category IN ('own', 'trend')),
	band text NOT NULL CHECK (band IN ('hot', 'digest')),
	trust text NOT NULL CHECK (trust IN ('unverified', 'sourced')),
	score smallint NOT NULL CHECK (score BETWEEN 0 AND 100),
	text_sealed bytea NOT NULL CHECK (octet_length(text_sealed) BETWEEN 1 AND 8192),
	cves text[] NOT NULL DEFAULT '{}' CHECK (cardinality(cves) <= 10),
	entities text[] NOT NULL DEFAULT '{}' CHECK (cardinality(entities) <= 20),
	link_hosts text[] NOT NULL DEFAULT '{}' CHECK (cardinality(link_hosts) <= 10),
	chat_count smallint NOT NULL DEFAULT 1 CHECK (chat_count BETWEEN 1 AND 100),
	first_seen_at timestamptz NOT NULL,
	last_seen_at timestamptz NOT NULL,
	read_at timestamptz,
	notified_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (owner_id, item_key),
	-- An unverified item is never hot.
	CHECK (band <> 'hot' OR trust = 'sourced'),
	CHECK (first_seen_at <= last_seen_at)
);
CREATE INDEX items_owner_last_seen_idx ON intel.items (owner_id, last_seen_at DESC);
CREATE INDEX items_owner_unread_hot_idx ON intel.items (owner_id) WHERE band = 'hot' AND read_at IS NULL;

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops security news: it fails while any item exists.
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM intel.items) THEN
		RAISE EXCEPTION 'intel: items exist; going down would drop them';
	END IF;
END
$$;
-- +goose StatementEnd

DROP TABLE intel.items;
-- Fails while schema intel still has other objects.
DROP SCHEMA intel;
