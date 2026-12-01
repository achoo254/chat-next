-- Search, extracted file text and the hidden-from-AI rule of the knowledge
-- base (ADR 0035).
--
-- The vectors are made by Go from vifold tokens (ADR 0005), never by the
-- text search parser: search_parts holds the document vector, cut into
-- parts that each stay under the tsvector size limit; search_chunks the
-- passages, each with its own vector, for the exact-accent ranking and the
-- excerpt; search_state what was indexed, under which rules version (a
-- change of the rules reindexes every document). suggest_words are the words
-- of each document that "did you mean" may offer; only words of documents
-- that are public and not hidden from AI are ever read from it, and that
-- condition is checked by the query itself, so a document that stops being
-- public, goes to the trash or is hidden stops counting in that same
-- transaction.
--
-- extractions is the queue of file text extraction (one file at a time),
-- with the state that keeps a file that crashed the parser from being sent
-- again.
--
-- ai_hidden(document) is the one rule of what AI may not read; missing data
-- counts as hidden. Expand-only: new tables and functions that the previous
-- binary never reads.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.search_state (
	document_id uuid PRIMARY KEY REFERENCES kb.documents (id) ON DELETE CASCADE,
	rules smallint NOT NULL CHECK (rules >= 1),
	version integer NOT NULL CHECK (version >= 0),
	-- The accented and folded words of the title, for the exact-accent rank.
	title_tsv tsvector NOT NULL,
	-- Words left out of the document vector (past its size bound).
	truncated boolean NOT NULL DEFAULT false,
	indexed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX search_state_rules_idx ON kb.search_state (rules);

CREATE TABLE kb.search_parts (
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	part smallint NOT NULL CHECK (part >= 0),
	tsv tsvector NOT NULL,
	PRIMARY KEY (document_id, part)
);
CREATE INDEX search_parts_tsv_idx ON kb.search_parts USING gin (tsv);

-- position orders the passages of a document; anchor is the stable link to
-- one (the slug of its heading, unique within the document).
CREATE TABLE kb.search_chunks (
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	position integer NOT NULL CHECK (position >= 0),
	anchor text NOT NULL,
	heading text NOT NULL DEFAULT '',
	body text NOT NULL,
	tsv tsvector NOT NULL,
	PRIMARY KEY (document_id, position)
);
CREATE INDEX search_chunks_tsv_idx ON kb.search_chunks USING gin (tsv);

CREATE TABLE kb.suggest_words (
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	word text NOT NULL CHECK (char_length(word) BETWEEN 3 AND 40),
	PRIMARY KEY (document_id, word)
);
CREATE INDEX suggest_words_trgm_idx ON kb.suggest_words USING gin (word public.gin_trgm_ops);
CREATE INDEX suggest_words_word_idx ON kb.suggest_words (word);

-- state: queued, running (sent to the parser; a process that stops then
-- leaves it so, and the next start counts the attempt), done or failed.
-- status says how much text came out; missing lists what could not be
-- read (parts left out because they may be hidden, or could not be told).
-- The text is only ever the visible content of the file.
CREATE TABLE kb.extractions (
	file_id uuid PRIMARY KEY REFERENCES kb.files (id) ON DELETE CASCADE,
	state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'failed')),
	status text CHECK (status IN ('complete', 'partial', 'no-text', 'ocr-unavailable', 'encrypted', 'corrupt', 'timeout',
		'too-complex', 'parser-crashed', 'unavailable')),
	missing text[] NOT NULL DEFAULT '{}',
	text text,
	attempts smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
	not_before timestamptz NOT NULL DEFAULT now(),
	started_at timestamptz,
	finished_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX extractions_queue_idx ON kb.extractions (not_before) WHERE state IN ('queued', 'running');

-- Whether collection c is hidden from AI: by itself or a collection above
-- it. A chain that cannot be followed to the top (a missing collection, a
-- loop, deeper than any collection may nest) counts as hidden.
-- +goose StatementBegin
CREATE FUNCTION kb.collection_ai_hidden(c uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
	WITH RECURSIVE up (id, parent_id, hidden, depth) AS (
		SELECT id, parent_id, hidden_from_ai, 1 FROM kb.collections WHERE id = c
		UNION ALL
		SELECT p.id, p.parent_id, p.hidden_from_ai, up.depth + 1 FROM kb.collections p JOIN up ON p.id = up.parent_id
		WHERE up.depth < 16
	)
	SELECT NOT EXISTS (SELECT 1 FROM up WHERE parent_id IS NULL)
		OR coalesce(bool_or(hidden IS NOT FALSE), true)
	FROM up
$$;
-- +goose StatementEnd

-- Whether document doc is hidden from AI: by itself, by its collection or
-- one above, or by a chat it was saved from. For each such chat the owner's
-- membership tells while it exists; kb.chat_ai_snapshots keeps the choice
-- once the membership is gone and the last hide even when the membership
-- was restored to an older state. Neither of them: hidden. A document that
-- is not found is hidden.
-- +goose StatementBegin
CREATE FUNCTION kb.ai_hidden(doc uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
	SELECT coalesce((
		SELECT d.hidden_from_ai IS NOT FALSE
			OR (d.collection_id IS NOT NULL AND kb.collection_ai_hidden(d.collection_id))
			OR EXISTS (
				SELECT 1 FROM kb.chat_sources s
				LEFT JOIN public.chat_members cm ON cm.chat_id = s.chat_id AND cm.user_id = s.user_id
				LEFT JOIN kb.chat_ai_snapshots a ON a.chat_id = s.chat_id AND a.user_id = s.user_id
				WHERE s.document_id = d.id
					AND (cm.hidden_from_ai IS TRUE OR a.hidden_from_ai IS TRUE
						OR (cm.user_id IS NULL AND a.user_id IS NULL)
						OR (cm.user_id IS NOT NULL AND cm.hidden_from_ai IS NULL)))
		FROM kb.documents d WHERE d.id = doc), true)
$$;
-- +goose StatementEnd

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP FUNCTION kb.ai_hidden(uuid);
DROP FUNCTION kb.collection_ai_hidden(uuid);
DROP TABLE kb.extractions;
DROP TABLE kb.suggest_words;
DROP TABLE kb.search_chunks;
DROP TABLE kb.search_parts;
DROP TABLE kb.search_state;
