-- The news collection is removed (ADR 0051, owner decision 18/12/2026): no
-- more security or architecture news. Every table of it goes with all its
-- rows (no dump was kept): the security news items, sources, reader and the
-- settled marks, the Architecture sources, settings, items, channel joins
-- and the map of its weekly digests and pattern notes. Migration 0026 ran
-- first, so every Architecture channel was left and no machine reads any
-- more.
--
-- The owner chose to delete the documents the weekly digest and pattern
-- notes became too: those kb.arch_notes names, those whose origin is
-- arch_digest and those tagged kien-truc-tuan or mau-kien-truc. They are
-- deleted for good as a purge from the trash deletes a document
-- (deleteDocuments): links, versions, tags, pins, reading positions, chat
-- sources, memory undo tokens, share links, article images and search rows
-- go, and their files leave kb.files with their objects queued in
-- public.kb_object_trash, which the housekeeping deletes from storage.
--
-- Contract: nothing in the server reads or writes these tables. Going down
-- runs the Up steps of the migrations that made them (0014 to 0020), which
-- gives them back empty; the deleted documents do not come back.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TEMPORARY TABLE kb_news_docs ON COMMIT DROP AS
	SELECT document_id AS id FROM kb.arch_notes
	UNION SELECT id FROM kb.documents WHERE origin = 'arch_digest'
	UNION SELECT document_id FROM kb.tags WHERE tag IN ('kien-truc-tuan', 'mau-kien-truc');

DELETE FROM kb.links WHERE source_id IN (SELECT id FROM kb_news_docs) OR target_id IN (SELECT id FROM kb_news_docs);
DELETE FROM kb.versions WHERE document_id IN (SELECT id FROM kb_news_docs);
DELETE FROM kb.tags WHERE document_id IN (SELECT id FROM kb_news_docs);
DELETE FROM kb.pins WHERE document_id IN (SELECT id FROM kb_news_docs);
DELETE FROM kb.reading_progress WHERE document_id IN (SELECT id FROM kb_news_docs);
DELETE FROM kb.chat_sources WHERE document_id IN (SELECT id FROM kb_news_docs);
DELETE FROM kb.memory_undos WHERE document_id IN (SELECT id FROM kb_news_docs);
DELETE FROM kb.share_links WHERE document_id IN (SELECT id FROM kb_news_docs);
DELETE FROM kb.article_images WHERE document_id IN (SELECT id FROM kb_news_docs);
DELETE FROM kb.search_chunks WHERE document_id IN (SELECT id FROM kb_news_docs);
DELETE FROM kb.search_parts WHERE document_id IN (SELECT id FROM kb_news_docs);
DELETE FROM kb.search_state WHERE document_id IN (SELECT id FROM kb_news_docs);
-- Versions and images no longer refer to the files: they go next, their
-- objects queued for deletion (as trashFiles).
WITH gone AS (
	DELETE FROM kb.files WHERE document_id IN (SELECT id FROM kb_news_docs) RETURNING object_key, tenant_id, upload_id
)
INSERT INTO public.kb_object_trash (object_key, tenant_id, upload_id)
SELECT object_key, tenant_id, upload_id FROM gone
ON CONFLICT (object_key) DO NOTHING;
DELETE FROM kb.documents WHERE id IN (SELECT id FROM kb_news_docs);

DROP TABLE kb.arch_notes;
DROP TABLE kb.arch_joins;
DROP TABLE kb.arch_items;
DROP TABLE kb.arch_sources;
DROP TABLE kb.arch_settings;
DROP TABLE kb.intel_sources_settled;
DROP TABLE kb.intel_reader;
DROP TABLE kb.intel_sources;
DROP TABLE kb.intel_items;

-- +goose Down

-- As the Up of 0014_intel_items.sql.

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


-- As the Up of 0015_intel_sources.sql.

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.intel_sources (
	owner_id   bigint NOT NULL,
	chat_id    bigint NOT NULL CHECK (chat_id > 0),
	title      text NOT NULL DEFAULT '' CHECK (char_length(title) <= 120),
	-- "telegram", "zalo", or "" for Chat itself.
	app        text NOT NULL DEFAULT '' CHECK (app ~ '^[a-z0-9_-]{0,32}$'),
	-- The newest message read; NULL until the reader noted the chat's
	-- newest message (nothing older is ever read).
	seen_seq   bigint CHECK (seen_seq >= 0),
	state      text NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'hidden', 'no_ai', 'error')),
	error      text CHECK (error ~ '^[a-z_]{1,48}$'),
	-- When the reader last read it; NULL before its first read.
	read_at    timestamptz,
	created_at timestamptz NOT NULL,
	PRIMARY KEY (owner_id, chat_id)
);

CREATE TABLE kb.intel_reader (
	owner_id     bigint PRIMARY KEY,
	-- public.machines.id of the chosen machine.
	machine_id   bigint NOT NULL CHECK (machine_id > 0),
	-- Its name when chosen, shown if the machine is removed later.
	machine_name text NOT NULL DEFAULT '' CHECK (char_length(machine_name) <= 64),
	chosen_at    timestamptz NOT NULL,
	-- When the machine last reported; NULL until it first did.
	seen_at      timestamptz
);


-- As the Up of 0016_intel_sources_settled.sql.

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.intel_sources_settled (
	owner_id   bigint PRIMARY KEY,
	settled_at timestamptz NOT NULL
);

-- Accounts that already have sources or a reader are settled.
INSERT INTO kb.intel_sources_settled (owner_id, settled_at)
	SELECT owner_id, now() FROM kb.intel_sources UNION SELECT owner_id, now() FROM kb.intel_reader
	ON CONFLICT DO NOTHING;


-- As the Up of 0017_arch.sql.

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.arch_settings (
	owner_id     bigint PRIMARY KEY,
	-- public.machines.id of the chosen reader; NULL while none is chosen.
	machine_id   bigint CHECK (machine_id > 0),
	-- Its name when chosen, shown if the machine is removed later.
	machine_name text NOT NULL DEFAULT '' CHECK (char_length(machine_name) <= 64),
	chosen_at    timestamptz,
	-- When the reader last reported; NULL until it first did.
	seen_at      timestamptz,
	-- The seed keywords of the source scout.
	keywords     text[] NOT NULL DEFAULT '{}' CHECK (cardinality(keywords) <= 30),
	CHECK ((machine_id IS NULL) = (chosen_at IS NULL))
);

CREATE TABLE kb.arch_sources (
	id                bigserial PRIMARY KEY,
	owner_id          bigint NOT NULL,
	kind              text NOT NULL CHECK (kind IN ('telegram', 'rss', 'hn_query', 'github_repo', 'bluesky_actor', 'reddit_sub')),
	-- The channel name without @, a feed URL, a query, a repository...
	ref               text NOT NULL CHECK (char_length(ref) BETWEEN 1 AND 200),
	title             text NOT NULL DEFAULT '' CHECK (char_length(title) <= 120),
	-- Who brought it: the scout of the reader machine, or the owner.
	origin            text NOT NULL CHECK (origin IN ('scout', 'owner')),
	-- The chat in Chat once the channel was joined.
	chat_id           bigint CHECK (chat_id > 0),
	-- The channel was joined for this feature, so dropping it leaves it.
	joined_by_feature boolean NOT NULL DEFAULT false,
	state             text NOT NULL CHECK (state IN ('candidate', 'trial', 'active', 'rejected', 'dropped')),
	-- How far the reader read, in the form of the kind.
	cursor            text CHECK (char_length(cursor) <= 200),
	-- Messages read and kept since the trial began.
	seen              integer NOT NULL DEFAULT 0 CHECK (seen >= 0),
	kept              integer NOT NULL DEFAULT 0 CHECK (kept >= 0),
	trial_since       timestamptz,
	-- The scout's score on a sample and its reason.
	score             smallint CHECK (score BETWEEN 0 AND 100),
	sample_reason     text NOT NULL DEFAULT '' CHECK (char_length(sample_reason) <= 200),
	decided_by        text CHECK (decided_by IN ('advisor', 'owner')),
	decision_p        smallint CHECK (decision_p BETWEEN 0 AND 100),
	decision_reason   text NOT NULL DEFAULT '' CHECK (char_length(decision_reason) <= 200),
	decided_at        timestamptz,
	-- How often the Advisor said "later", and when to ask again.
	ask_count         smallint NOT NULL DEFAULT 0 CHECK (ask_count >= 0),
	next_ask_at       timestamptz,
	read_state        text NOT NULL DEFAULT 'ok' CHECK (read_state IN ('ok', 'hidden', 'no_ai', 'error', 'waiting_join')),
	error             text CHECK (error ~ '^[a-z_]{1,48}$'),
	-- When the server asked to join the channel; NULL while not asked (or
	-- held back by the daily cap).
	join_requested_at timestamptz,
	-- When the server last asked to leave the channel of a rejected or
	-- dropped source joined for this feature; NULL while not asked.
	leave_requested_at timestamptz,
	read_at           timestamptz,
	created_at        timestamptz NOT NULL,
	UNIQUE (owner_id, kind, ref)
);
CREATE INDEX arch_sources_owner_state_idx ON kb.arch_sources (owner_id, state);

CREATE TABLE kb.arch_items (
	id             bigserial PRIMARY KEY,
	owner_id       bigint NOT NULL,
	-- The machine's key of the original article (from its normalized URL):
	-- the same article from another source updates the row.
	item_key       text NOT NULL CHECK (char_length(item_key) BETWEEN 8 AND 64),
	kind           text NOT NULL CHECK (kind IN ('pattern', 'release', 'case_study', 'discussion')),
	title_sealed   bytea NOT NULL CHECK (octet_length(title_sealed) BETWEEN 1 AND 2048),
	summary_sealed bytea NOT NULL CHECK (octet_length(summary_sealed) BETWEEN 1 AND 8192),
	-- The original article; '' (and its host '') for a post without a link
	-- to one, kept for its own words.
	primary_url    text NOT NULL CHECK (char_length(primary_url) <= 2048),
	primary_host   text NOT NULL CHECK (char_length(primary_host) <= 253),
	source_ids     bigint[] NOT NULL CHECK (cardinality(source_ids) BETWEEN 1 AND 20),
	source_count   smallint NOT NULL DEFAULT 1 CHECK (source_count >= 1),
	social_score   integer NOT NULL DEFAULT 0 CHECK (social_score >= 0),
	score          smallint NOT NULL CHECK (score BETWEEN 0 AND 100),
	first_seen_at  timestamptz NOT NULL,
	last_seen_at   timestamptz NOT NULL,
	read_at        timestamptz,
	created_at     timestamptz NOT NULL,
	UNIQUE (owner_id, item_key),
	CHECK (first_seen_at <= last_seen_at)
);
CREATE INDEX arch_items_owner_id_idx ON kb.arch_items (owner_id, id DESC);
CREATE INDEX arch_items_owner_unread_idx ON kb.arch_items (owner_id) WHERE read_at IS NULL;

CREATE TABLE kb.arch_joins (
	owner_id  bigint NOT NULL,
	-- The day in Vietnam time.
	joined_on date NOT NULL,
	count     smallint NOT NULL CHECK (count >= 0),
	PRIMARY KEY (owner_id, joined_on)
);


-- As the Up of 0018_intel_low_band.sql.

SET LOCAL lock_timeout = '5s';

ALTER TABLE kb.intel_items DROP CONSTRAINT intel_items_band_check;
ALTER TABLE kb.intel_items ADD CONSTRAINT intel_items_band_check CHECK (band IN ('hot', 'digest', 'low'));


-- As the Up of 0019_arch_original_title.sql.

SET LOCAL lock_timeout = '5s';

ALTER TABLE kb.arch_items ADD COLUMN original_title_sealed bytea CHECK (octet_length(original_title_sealed) BETWEEN 1 AND 2048);
CREATE INDEX arch_items_owner_untranslated_idx ON kb.arch_items (owner_id, id DESC) WHERE original_title_sealed IS NULL;


-- As the Up of 0020_arch_notes.sql.

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.arch_notes (
	owner_id    bigint NOT NULL,
	-- digest: the week's digest, note_key its ISO week (2026-W49);
	-- pattern: a pattern note, note_key its topic in kebab-case.
	kind        text NOT NULL CHECK (kind IN ('digest', 'pattern')),
	note_key    text NOT NULL CHECK (char_length(note_key) BETWEEN 1 AND 60),
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	created_at  timestamptz NOT NULL,
	updated_at  timestamptz NOT NULL,
	PRIMARY KEY (owner_id, kind, note_key),
	CHECK ((kind = 'digest' AND note_key ~ '^[0-9]{4}-W[0-9]{2}$') OR (kind = 'pattern' AND note_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'))
);
CREATE INDEX arch_notes_document_idx ON kb.arch_notes (document_id);

ALTER TABLE kb.arch_settings ADD COLUMN notes_collection_id uuid REFERENCES kb.collections (id) ON DELETE SET NULL;
