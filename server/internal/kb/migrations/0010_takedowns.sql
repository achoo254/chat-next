-- What operators took down from the share site (ADR 0035): a shared
-- document reported for abuse is made private and its links revoked; this
-- keeps who did it, when and why. An operator sees only what outsiders saw,
-- never a private document. operator_id has no foreign key, as in
-- moderation_log: the record outlives the operator's account.
--
-- Expand-only: the previous binary never reads or writes this table.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.takedowns (
	id uuid PRIMARY KEY,
	tenant_id text NOT NULL REFERENCES public.tenants (id),
	document_id uuid NOT NULL REFERENCES kb.documents (id) ON DELETE CASCADE,
	operator_id bigint NOT NULL,
	reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
	was_public boolean NOT NULL,
	links_revoked integer NOT NULL CHECK (links_revoked >= 0),
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX takedowns_document_idx ON kb.takedowns (document_id);
CREATE INDEX takedowns_tenant_idx ON kb.takedowns (tenant_id, created_at DESC);

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb.takedowns;
