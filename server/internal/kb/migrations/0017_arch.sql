-- The Architecture menu (ADR 0042): news and pattern notes about software
-- architecture and solutions that the owner's own tunelo machine reads in
-- Telegram channels and open networks, apart from the security news.
--
-- kb.arch_settings holds the one machine the owner chose to read them (its
-- own choice, apart from kb.intel_reader) and the seed keywords of the
-- source scout. kb.arch_sources lists the sources and candidates with what
-- the Advisor decided of each (the owner's decision always wins).
-- kb.arch_items holds the news: one row per original article, its title and
-- summary sealed with package sealbox (bound to the owner and the item key).
-- kb.arch_joins counts the channels joined for the owner per day (capped).
-- Read and changed by their owner only; deleted with the account
-- (DeleteAccount).
--
-- Expand-only: the previous binary never reads these tables.

-- +goose Up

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

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops architecture news: it fails while any item exists.
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM kb.arch_items) THEN
		RAISE EXCEPTION 'kb: architecture news exists; going down would drop it';
	END IF;
END
$$;
-- +goose StatementEnd

DROP TABLE kb.arch_joins;
DROP TABLE kb.arch_items;
DROP TABLE kb.arch_sources;
DROP TABLE kb.arch_settings;
