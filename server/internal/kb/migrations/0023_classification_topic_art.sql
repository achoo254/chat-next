-- The knowledge base is managed by AI (owner decision 07/12/2026): each
-- document carries a classification, chosen by the Advisor or by the owner,
-- and the topic tree (tags with "/") has a crystal per root branch.
--
-- kb.documents.classification is public, normal (the default) or
-- confidential. A confidential document is never public and never has a
-- live share link (the service refuses both; the CHECK below guards the
-- first). classification_by says who chose it last (advisor or owner; NULL
-- for the default), classification_meta keeps the Advisor's weighing
-- (probabilities, verdict, when). Every public document starts public.
--
-- trash_reason and trash_kept_id say why the owner's machine sent a
-- document to the trash (its weekly clean-up) and which document it kept
-- instead; a restore clears them.
--
-- kb.topic_art maps a root branch of the owner's topic tree to one of the
-- 16 crystals of the previous knowledge base; it goes with the account.
--
-- Expand-only: the previous binary never reads these columns or the table,
-- and its inserts take the defaults.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE kb.documents
	ADD COLUMN classification text NOT NULL DEFAULT 'normal'
		CHECK (classification IN ('public', 'normal', 'confidential')),
	ADD COLUMN classification_by text CHECK (classification_by IN ('advisor', 'owner')),
	ADD COLUMN classification_meta jsonb CHECK (jsonb_typeof(classification_meta) = 'object'),
	ADD COLUMN trash_reason text CHECK (char_length(trash_reason) BETWEEN 1 AND 200),
	ADD COLUMN trash_kept_id uuid REFERENCES kb.documents (id) ON DELETE SET NULL;

UPDATE kb.documents SET classification = 'public' WHERE is_public;

ALTER TABLE kb.documents ADD CONSTRAINT documents_confidential_not_public
	CHECK (classification <> 'confidential' OR NOT is_public);

CREATE TABLE kb.topic_art (
	owner_id   bigint NOT NULL,
	branch     text NOT NULL CHECK (char_length(branch) BETWEEN 1 AND 64),
	crystal    text NOT NULL CHECK (crystal IN ('networking', 'kubernetes', 'linux', 'observability', 'docker', 'weekly',
		'personal', 'cloud', 'ai', 'database', 'devops', 'email', 'legal', 'marketing', 'security', 'webdev')),
	updated_at timestamptz NOT NULL,
	PRIMARY KEY (owner_id, branch)
);

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Every document stays; only its classification and the crystals go.
DROP TABLE kb.topic_art;
ALTER TABLE kb.documents
	DROP CONSTRAINT documents_confidential_not_public,
	DROP COLUMN trash_kept_id,
	DROP COLUMN trash_reason,
	DROP COLUMN classification_meta,
	DROP COLUMN classification_by,
	DROP COLUMN classification;
