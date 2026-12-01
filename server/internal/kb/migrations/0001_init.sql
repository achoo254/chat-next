-- The knowledge base tables (ADR 0035). Every table is named with its
-- schema; foreign keys go from kb to public (users, tenants), never the other
-- way. Only package kb queries these tables (guard_test.go).
--
-- Documents, versions, files and share links keep the UUIDs of the previous
-- knowledge base (the exception to ADR 0001), so old /d/<uuid> addresses,
-- [[ ]] links and citations keep working.

-- +goose Up

SET LOCAL lock_timeout = '5s';

-- Nested folders of one owner. purpose 'memory' holds the AI memory topics
-- (one such collection per owner).
CREATE TABLE kb.collections (
	id uuid PRIMARY KEY,
	tenant_id text NOT NULL REFERENCES public.tenants (id),
	owner_id bigint NOT NULL REFERENCES public.users (id),
	parent_id uuid REFERENCES kb.collections (id),
	name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
	sort_order integer NOT NULL DEFAULT 0,
	hidden_from_ai boolean NOT NULL DEFAULT false,
	purpose text CHECK (purpose IN ('memory')),
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE INDEX collections_owner_idx ON kb.collections (owner_id, parent_id);
CREATE UNIQUE INDEX collections_owner_purpose_idx ON kb.collections (owner_id, purpose) WHERE purpose IS NOT NULL;

-- A document of one owner (a user of the chat; author_name is only shown).
-- scope is the owner's own choice, apart from is_public and the collection.
-- indexable lets search engines list a public document. deleted_at set: in
-- the owner's trash for 30 days, invisible to everyone else.
CREATE TABLE kb.documents (
	id uuid PRIMARY KEY,
	tenant_id text NOT NULL REFERENCES public.tenants (id),
	owner_id bigint NOT NULL REFERENCES public.users (id),
	scope text NOT NULL CHECK (scope IN ('personal', 'library')),
	collection_id uuid REFERENCES kb.collections (id) ON DELETE SET NULL,
	title text NOT NULL CHECK (char_length(title) <= 200),
	kind text NOT NULL CHECK (kind IN ('lab', 'note', 'process', 'office', 'web', 'journey')),
	lang text NOT NULL CHECK (lang IN ('vi', 'en')),
	translation_group_id uuid,
	is_public boolean NOT NULL DEFAULT false,
	indexable boolean NOT NULL DEFAULT false,
	hidden_from_ai boolean NOT NULL DEFAULT false,
	author_name text,
	sort_order integer NOT NULL DEFAULT 0,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	deleted_at timestamptz,
	CHECK (NOT indexable OR is_public)
);
CREATE INDEX documents_owner_idx ON kb.documents (tenant_id, owner_id) WHERE deleted_at IS NULL;
CREATE INDEX documents_public_idx ON kb.documents (tenant_id) WHERE is_public AND deleted_at IS NULL;
CREATE INDEX documents_collection_idx ON kb.documents (collection_id);
CREATE INDEX documents_translation_group_idx ON kb.documents (translation_group_id);
CREATE INDEX documents_trash_idx ON kb.documents (deleted_at) WHERE deleted_at IS NOT NULL;

-- Stored files. pending: the object may not be whole yet; only ready files
-- are served and backed up.
CREATE TABLE kb.files (
	id uuid PRIMARY KEY,
	tenant_id text NOT NULL REFERENCES public.tenants (id),
	owner_id bigint NOT NULL REFERENCES public.users (id),
	document_id uuid REFERENCES kb.documents (id) ON DELETE SET NULL,
	object_key text NOT NULL UNIQUE,
	sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
	original_name text NOT NULL,
	mime text NOT NULL,
	size bigint NOT NULL CHECK (size >= 0),
	state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready')),
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX files_document_idx ON kb.files (document_id);

-- Every saved version, never changed once written (versions_immutable).
-- content_hash is the SHA-256 of markdown (hex).
CREATE TABLE kb.versions (
	id uuid PRIMARY KEY,
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	version integer NOT NULL CHECK (version >= 1),
	title text NOT NULL DEFAULT '',
	markdown text,
	file_id uuid REFERENCES kb.files (id),
	author_id bigint NOT NULL REFERENCES public.users (id),
	via text NOT NULL CHECK (via IN ('editor', 'api', 'import', 'restore', 'translation')),
	ai_made boolean NOT NULL DEFAULT false,
	summary text,
	restored_from integer,
	content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
	created_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (document_id, version),
	CHECK (markdown IS NOT NULL OR file_id IS NOT NULL)
);

-- +goose StatementBegin
CREATE FUNCTION kb.versions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'kb.versions rows are never changed';
END;
$$;
-- +goose StatementEnd
CREATE TRIGGER versions_immutable BEFORE UPDATE ON kb.versions
	FOR EACH ROW EXECUTE FUNCTION kb.versions_immutable();

CREATE TABLE kb.tags (
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	tag text NOT NULL CHECK (char_length(tag) BETWEEN 1 AND 64),
	PRIMARY KEY (document_id, tag)
);
CREATE INDEX tags_tag_idx ON kb.tags (tag);

-- Documents a user pinned (their own, or public ones of others).
CREATE TABLE kb.pins (
	user_id bigint NOT NULL REFERENCES public.users (id),
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	sort_order integer NOT NULL DEFAULT 0,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (user_id, document_id)
);
CREATE INDEX pins_document_idx ON kb.pins (document_id);

-- [[ ]] links written in a document (wikilink) and labelled relations.
-- target_title is the title as written; target_id the document it resolved
-- to for the source's owner, NULL while it resolves to none. Purging either
-- side removes the link.
CREATE TABLE kb.links (
	id uuid PRIMARY KEY,
	source_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	target_id uuid REFERENCES kb.documents (id) ON DELETE CASCADE,
	target_title text NOT NULL DEFAULT '',
	kind text NOT NULL CHECK (kind IN ('wikilink', 'relation')),
	label text,
	created_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (source_id, target_id, kind),
	CHECK (target_id IS NOT NULL OR target_title <> '')
);
CREATE INDEX links_source_idx ON kb.links (source_id);
CREATE INDEX links_target_idx ON kb.links (target_id);

CREATE TABLE kb.reading_progress (
	user_id bigint NOT NULL REFERENCES public.users (id),
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	progress smallint NOT NULL CHECK (progress BETWEEN 0 AND 100),
	anchor text,
	updated_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (user_id, document_id)
);
CREATE INDEX reading_progress_document_idx ON kb.reading_progress (document_id);

-- The chat message a document was saved from. No foreign key to the chat or
-- the message: the document stays when either goes.
CREATE TABLE kb.chat_sources (
	id uuid PRIMARY KEY,
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	user_id bigint NOT NULL REFERENCES public.users (id),
	chat_id bigint NOT NULL,
	seq bigint NOT NULL,
	saved_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_sources_document_idx ON kb.chat_sources (document_id);
CREATE INDEX chat_sources_user_chat_idx ON kb.chat_sources (user_id, chat_id);

-- Whether a user hid a source chat from AI, kept here because the chat
-- membership that holds it may go (leaving or deleting the chat). Written in
-- the transaction of every hide and unhide and before the membership row is
-- deleted. A missing row reads as hidden.
CREATE TABLE kb.chat_ai_snapshots (
	tenant_id text NOT NULL REFERENCES public.tenants (id),
	user_id bigint NOT NULL REFERENCES public.users (id),
	chat_id bigint NOT NULL,
	hidden_from_ai boolean NOT NULL,
	updated_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (user_id, chat_id)
);

-- Writes sent with an operation id: the same id again returns result
-- instead of writing twice. request_hash tells a different request that
-- reuses the id. Rows go after 30 days.
CREATE TABLE kb.operations (
	user_id bigint NOT NULL REFERENCES public.users (id),
	op_id text NOT NULL CHECK (op_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
	kind text NOT NULL,
	request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
	result jsonb,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (user_id, op_id)
);
CREATE INDEX operations_created_idx ON kb.operations (created_at);

-- One AI memory write that can still be undone (24 hours, once): a topic is
-- a document in the owner's memory collection, line the fact written to it.
-- Only the SHA-256 of the undo token is kept.
CREATE TABLE kb.memory_undos (
	token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
	user_id bigint NOT NULL REFERENCES public.users (id),
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	action text NOT NULL CHECK (action IN ('created', 'appended')),
	previous_version integer,
	written_version integer NOT NULL,
	line text NOT NULL,
	expires_at timestamptz NOT NULL,
	used_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX memory_undos_expires_idx ON kb.memory_undos (expires_at);
CREATE INDEX memory_undos_document_idx ON kb.memory_undos (document_id);

-- Secret share links: only the SHA-256 of the token, and its last four
-- characters to tell links apart. One live link per document.
CREATE TABLE kb.share_links (
	id uuid PRIMARY KEY,
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
	last4 text NOT NULL DEFAULT '',
	created_by bigint NOT NULL REFERENCES public.users (id),
	expires_at timestamptz,
	revoked_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX share_links_one_live_idx ON kb.share_links (document_id) WHERE revoked_at IS NULL;

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb.share_links;
DROP TABLE kb.memory_undos;
DROP TABLE kb.operations;
DROP TABLE kb.chat_ai_snapshots;
DROP TABLE kb.chat_sources;
DROP TABLE kb.reading_progress;
DROP TABLE kb.links;
DROP TABLE kb.pins;
DROP TABLE kb.tags;
DROP TABLE kb.versions;
DROP FUNCTION kb.versions_immutable();
DROP TABLE kb.files;
DROP TABLE kb.documents;
DROP TABLE kb.collections;
