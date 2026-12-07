-- Collections a person made are gone (ADR 0044); every document stays. A
-- collection is a person's when neither it nor any collection above it has
-- a purpose: the trees of the memory («Trí nhớ», with its topics below) and
-- of «AI ghi» are the system's and stay, and a system collection a person
-- had put under one of theirs comes back to the top level.
--
-- For each document in a person's collection:
--   - the name of that collection and of every one above it becomes a tag,
--     as tags are kept (whitespace collapsed, at most 64 characters, a tag
--     the document has already, case aside, not added twice), the nearest
--     collection first; past 32 tags the farthest names are left out
--     (counted in a NOTICE);
--   - a collection hidden from AI (by itself or one above it) hides the
--     document itself;
--   - former_collections keeps, nearest first, the id, name and tag of
--     each of those collections: a privacy log event about one of them
--     (hide, move under a hidden one) still finds its documents on a
--     replay, and an AI tool still given an old collection id still finds
--     its tag;
--   - it leaves the collection, and its search row is marked stale so the
--     housekeeping indexes the new tags (search keeps the old row until
--     then).
-- Then the person's collections are deleted, and a new top-level collection
-- must have a purpose. The transaction fails when the number of documents
-- changed, a document still points at a deleted collection, or fewer
-- documents are hidden from AI than before.
--
-- kb.arch_settings.notes_collection_id is no longer read (the architecture
-- notes carry only their tags); it is emptied here with its collection.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE kb.documents ADD COLUMN IF NOT EXISTS former_collections jsonb;

-- Every collection with each collection above it (itself at depth 0).
CREATE TEMPORARY TABLE kb_mig_chain ON COMMIT DROP AS
WITH RECURSIVE up (collection_id, ancestor_id, depth, parent_id, purpose, name) AS (
	SELECT c.id, c.id, 0, c.parent_id, c.purpose, c.name FROM kb.collections c
	UNION ALL
	SELECT up.collection_id, p.id, up.depth + 1, p.parent_id, p.purpose, p.name
	FROM up JOIN kb.collections p ON p.id = up.parent_id
	WHERE up.depth < 64
)
SELECT * FROM up;

-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM kb_mig_chain GROUP BY collection_id HAVING count(*) FILTER (WHERE parent_id IS NULL) <> 1) THEN
		RAISE EXCEPTION 'kb: a collection does not lead to exactly one top-level collection (a loop or a chain deeper than 64)';
	END IF;
END $$;
-- +goose StatementEnd

CREATE TEMPORARY TABLE kb_mig_user ON COMMIT DROP AS
SELECT collection_id AS id FROM kb_mig_chain GROUP BY collection_id HAVING bool_and(purpose IS NULL);

CREATE TEMPORARY TABLE kb_mig_docs ON COMMIT DROP AS
SELECT d.id, d.collection_id, kb.collection_ai_hidden(d.collection_id) AS hidden
FROM kb.documents d JOIN kb_mig_user u ON u.id = d.collection_id;

CREATE TEMPORARY TABLE kb_mig_before ON COMMIT DROP AS
SELECT (SELECT count(*) FROM kb.documents) AS documents,
	(SELECT count(*) FROM kb.documents d WHERE kb.ai_hidden(d.id)) AS hidden;

-- The candidate tags of each document: its collection and those above it.
CREATE TEMPORARY TABLE kb_mig_tags ON COMMIT DROP AS
SELECT md.id AS document_id, ch.depth, ch.ancestor_id, ch.name,
	btrim(left(btrim(regexp_replace(ch.name, '\s+', ' ', 'g')), 64)) AS tag
FROM kb_mig_docs md JOIN kb_mig_chain ch ON ch.collection_id = md.collection_id;

CREATE TEMPORARY TABLE kb_mig_new_tags ON COMMIT DROP AS
SELECT r.document_id, r.tag, r.rn, r.have FROM (
	SELECT c.document_id, c.tag,
		row_number() OVER (PARTITION BY c.document_id ORDER BY c.depth) AS rn,
		(SELECT count(*) FROM kb.tags t WHERE t.document_id = c.document_id) AS have
	FROM (
		SELECT DISTINCT ON (document_id, lower(tag)) document_id, tag, depth
		FROM kb_mig_tags WHERE tag <> ''
		ORDER BY document_id, lower(tag), depth
	) c
	WHERE NOT EXISTS (SELECT 1 FROM kb.tags t WHERE t.document_id = c.document_id AND lower(t.tag) = lower(c.tag))
) r;

-- +goose StatementBegin
DO $$
DECLARE
	dropped bigint;
BEGIN
	SELECT count(*) INTO dropped FROM kb_mig_new_tags WHERE rn + have > 32;
	IF dropped > 0 THEN
		RAISE NOTICE 'kb: % collection names were not added as tags: their documents would pass 32 tags', dropped;
	END IF;
END $$;
-- +goose StatementEnd

INSERT INTO kb.tags (document_id, tag)
SELECT document_id, tag FROM kb_mig_new_tags WHERE rn + have <= 32;

UPDATE kb.documents d SET former_collections = coalesce(d.former_collections, '[]'::jsonb) || f.chain
FROM (
	SELECT document_id, jsonb_agg(jsonb_build_object('id', ancestor_id, 'name', name, 'tag', tag) ORDER BY depth) AS chain
	FROM kb_mig_tags GROUP BY document_id
) f
WHERE d.id = f.document_id;

UPDATE kb.documents d SET hidden_from_ai = true FROM kb_mig_docs md WHERE d.id = md.id AND md.hidden;

UPDATE kb.documents d SET collection_id = NULL FROM kb_mig_docs md WHERE d.id = md.id;

-- A rules number no binary indexes under: IndexStale rebuilds the row.
UPDATE kb.search_state st SET rules = 32767 FROM kb_mig_docs md WHERE st.document_id = md.id;

UPDATE kb.arch_settings SET notes_collection_id = NULL WHERE notes_collection_id IN (SELECT id FROM kb_mig_user);

UPDATE kb.collections c SET parent_id = NULL
WHERE c.parent_id IN (SELECT id FROM kb_mig_user) AND c.id NOT IN (SELECT id FROM kb_mig_user);

DELETE FROM kb.collections WHERE id IN (SELECT id FROM kb_mig_user);

-- +goose StatementBegin
DO $$
DECLARE
	before kb_mig_before%ROWTYPE;
BEGIN
	SELECT * INTO before FROM kb_mig_before;
	IF (SELECT count(*) FROM kb.documents) <> before.documents THEN
		RAISE EXCEPTION 'kb: the number of documents changed';
	END IF;
	IF EXISTS (SELECT 1 FROM kb.documents d WHERE d.collection_id IS NOT NULL
		AND NOT EXISTS (SELECT 1 FROM kb.collections c WHERE c.id = d.collection_id)) THEN
		RAISE EXCEPTION 'kb: a document points at a deleted collection';
	END IF;
	IF EXISTS (SELECT 1 FROM kb.documents d JOIN kb_mig_docs md ON md.id = d.id WHERE d.collection_id IS NOT NULL) THEN
		RAISE EXCEPTION 'kb: a document is still in a collection a person made';
	END IF;
	IF (SELECT count(*) FROM kb.documents d WHERE kb.ai_hidden(d.id)) < before.hidden THEN
		RAISE EXCEPTION 'kb: fewer documents are hidden from AI than before';
	END IF;
END $$;
-- +goose StatementEnd

ALTER TABLE kb.collections ADD CONSTRAINT collections_root_has_purpose CHECK (parent_id IS NOT NULL OR purpose IS NOT NULL);

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- The deleted collections are not made again: their names stay as tags and
-- in kb.documents.former_collections (kept, so going up again only adds to
-- it). Bring them back from a backup if needed.
ALTER TABLE kb.collections DROP CONSTRAINT collections_root_has_purpose;
