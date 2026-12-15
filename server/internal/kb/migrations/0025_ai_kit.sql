-- The user's AI kit (ADR 0050): the Claude Code plugins the user wrote
-- (skills, agents), kept with every version. An AI session proposes a whole
-- plugin as one version (status proposed, no version number yet); one of
-- the user's tunelo machines checks it and Jev, or the user, approves or
-- rejects it. Approval numbers it from the plugin's latest_version and its
-- bump, and the machine holding the publish lease pushes approved versions
-- into the user's marketplace repository and marks them published. A
-- rollback is a new version holding the bundle of an older one. A bundle
-- (a tar.gz of the plugin's files, built by the server) never changes once
-- written; the server only rewrites plugin.json's version when it approves.
-- Each machine reports what it runs (ai_kit_machines). Deleted with the
-- account (DeleteAccount), exported under kb/ai_kit/.
--
-- Expand-only: the previous binary never reads these tables.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.ai_kit_plugins (
	owner_id       bigint NOT NULL,
	name           text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
	scope          text NOT NULL CHECK (scope IN ('global', 'repo')),
	repo           text CHECK (repo ~ '^[a-z0-9][a-z0-9.-]*(/[a-z0-9._-]+){1,4}$' AND char_length(repo) <= 59),
	description    text NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
	latest_version text CHECK (latest_version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'),
	deleted        boolean NOT NULL DEFAULT false,
	created_at     timestamptz NOT NULL,
	updated_at     timestamptz NOT NULL,
	PRIMARY KEY (owner_id, name),
	CHECK ((scope = 'repo') = (repo IS NOT NULL))
);

CREATE TABLE kb.ai_kit_versions (
	id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	owner_id       bigint NOT NULL,
	name           text NOT NULL,
	version        text CHECK (version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'),
	status         text NOT NULL CHECK (status IN ('proposed', 'rejected', 'approved', 'published')),
	bundle         bytea NOT NULL CHECK (octet_length(bundle) <= 3145728),
	sha256         text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
	size           integer NOT NULL CHECK (size > 0),
	files          integer NOT NULL CHECK (files BETWEEN 1 AND 300),
	base_version   text,
	bump           text NOT NULL CHECK (bump IN ('patch', 'minor', 'major')),
	summary        text NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 2000),
	proposed_by    text NOT NULL CHECK (proposed_by ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
	check_report   jsonb,
	reviewed_by    text CHECK (reviewed_by ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
	decision       text CHECK (decision IN ('jev', 'owner', 'rollback')),
	jev            jsonb,
	reason         text CHECK (char_length(reason) <= 1000),
	rollback_of    text,
	publish_commit text CHECK (publish_commit ~ '^[0-9a-f]{7,64}$'),
	proposed_at    timestamptz NOT NULL,
	decided_at     timestamptz,
	published_at   timestamptz,
	FOREIGN KEY (owner_id, name) REFERENCES kb.ai_kit_plugins (owner_id, name) ON DELETE CASCADE,
	UNIQUE (owner_id, name, version),
	-- A version number is given on approval, and only then.
	CHECK ((version IS NOT NULL) = (status IN ('approved', 'published')))
);

CREATE INDEX ai_kit_versions_pending ON kb.ai_kit_versions (owner_id, proposed_at) WHERE status = 'proposed';

CREATE TABLE kb.ai_kit_machines (
	owner_id    bigint NOT NULL,
	machine     text NOT NULL CHECK (machine ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
	report      jsonb NOT NULL,
	reported_at timestamptz NOT NULL,
	PRIMARY KEY (owner_id, machine)
);

-- One machine at a time pushes approved versions into the marketplace.
CREATE TABLE kb.ai_kit_publish_lease (
	owner_id bigint PRIMARY KEY,
	machine  text NOT NULL,
	until    timestamptz NOT NULL
);

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb.ai_kit_publish_lease;
DROP TABLE kb.ai_kit_machines;
DROP TABLE kb.ai_kit_versions;
DROP TABLE kb.ai_kit_plugins;
