-- How often AI looks things up in the knowledge base, so the owner can tell
-- whether what AI writes there is ever read: ai_searches counts a user's
-- searches and those that found nothing, ai_reads counts for one document how
-- often it came up in a search (found) and was read whole (opened). Counts by
-- UTC day and caller only: never a query, never words of a document. caller
-- is who asked, as tunelo says: an AI session it opened (session), an AI in a
-- terminal (terminal), tunelo's own background work (machine), or anything
-- that does not say (other). Rows go after a year, with the document or with
-- the account (DeleteAccount); exported as kb/ai_reads.json and
-- kb/ai_searches.json.
--
-- Expand-only: the previous binary never reads these tables.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.ai_searches (
	user_id  bigint NOT NULL,
	day      date NOT NULL,
	caller   text NOT NULL CHECK (caller IN ('session', 'terminal', 'machine', 'other')),
	searches integer NOT NULL DEFAULT 0 CHECK (searches >= 0),
	empty    integer NOT NULL DEFAULT 0 CHECK (empty >= 0),
	PRIMARY KEY (user_id, day, caller)
);

CREATE TABLE kb.ai_reads (
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	user_id     bigint NOT NULL,
	day         date NOT NULL,
	caller      text NOT NULL CHECK (caller IN ('session', 'terminal', 'machine', 'other')),
	found       integer NOT NULL DEFAULT 0 CHECK (found >= 0),
	opened      integer NOT NULL DEFAULT 0 CHECK (opened >= 0),
	PRIMARY KEY (document_id, user_id, day, caller)
);
CREATE INDEX ai_reads_user_day_idx ON kb.ai_reads (user_id, day);

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb.ai_reads;
DROP TABLE kb.ai_searches;
