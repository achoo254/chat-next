-- The reply assistant and contact profiles (ReplyAssistantService and
-- MachineAgentService.BeginChatAnalysis / PutChatAnalysis /
-- PutContactSuggestions).
--
-- contact_profiles: what the user keeps of a person of their Telegram or
-- Zalo bridge accounts ("Danh bạ" sections). Not the privacy contacts
-- (contacts): no audience reads it. The AI fields are Telegram only.
-- ai_source_chats are the chats whose analyses wrote the AI fields: while
-- the user hides one of them from AI, the fields are neither handed to an
-- AI nor changed by one. Deleting such a chat removes the member row that
-- says it is hidden, so ai_withheld keeps it so until the user empties the
-- AI fields.
-- contact_open_items: what the user or the person still owes, found by an
-- analysis, for people with a profile only; gone with the profile.
-- chat_reply_analyses: the 5 newest results per (owner, chat); result is
-- work content (bounded, never indexed).
-- reply_draft_outcomes: what the user did with each draft; the draft text
-- of sent drafts is the voice example of later runs.
-- reply_analysis_runs: one row per BeginChatAnalysis, for the daily caps
-- (Asia/Saigon days) and to bind a result to its run; rows older than 8
-- days go when the owner's next run begins.
-- contact_role_suggestions: a machine's guess of a candidate's role.
-- advisor_profiles gets the caps, machines the work credentials flag.
--
-- Hiding a chat from AI, leaving it or clearing it (and deleting it, which
-- removes the member rows) forgets its analyses and draft outcomes for that
-- member; erasing an account removes every row it owns or is the subject
-- of (triggers below; deleting a user row cascades).
--
-- Expand-only: new tables, columns with defaults and triggers; the previous
-- binary neither reads nor writes them.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE contact_profiles (
	owner_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	app text NOT NULL CHECK (app IN ('telegram', 'zalo')),
	display_name text NOT NULL DEFAULT '' CHECK (char_length(display_name) <= 64),
	address_form text NOT NULL DEFAULT '' CHECK (char_length(address_form) <= 64),
	role text NOT NULL CHECK (role IN ('boss', 'colleague', 'other_dept', 'family')),
	department text NOT NULL DEFAULT '' CHECK (char_length(department) <= 64),
	projects text[] NOT NULL DEFAULT '{}' CHECK (cardinality(projects) <= 20),
	notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 2000),
	ai_summary text NOT NULL DEFAULT '' CHECK (char_length(ai_summary) <= 2000),
	ai_topics text[] NOT NULL DEFAULT '{}' CHECK (cardinality(ai_topics) <= 20),
	-- No foreign keys: an id whose chat is gone matches no member row.
	ai_source_chats bigint[] NOT NULL DEFAULT '{}',
	ai_withheld boolean NOT NULL DEFAULT false,
	ai_updated_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (owner_id, user_id),
	CONSTRAINT contact_profiles_ai_telegram_only CHECK (app = 'telegram' OR (ai_summary = '' AND cardinality(ai_topics) = 0))
);
CREATE INDEX contact_profiles_user_idx ON contact_profiles (user_id);

CREATE TABLE contact_open_items (
	id bigserial PRIMARY KEY,
	owner_id bigint NOT NULL,
	profile_user_id bigint NOT NULL,
	chat_id bigint NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
	text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 500),
	direction text NOT NULL CHECK (direction IN ('owner_owes', 'they_owe')),
	due_at timestamptz,
	status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed')),
	-- No foreign key: analyses are pruned, the item stays.
	source_analysis_id bigint,
	reminded_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	FOREIGN KEY (owner_id, profile_user_id) REFERENCES contact_profiles (owner_id, user_id) ON DELETE CASCADE
);
CREATE INDEX contact_open_items_owner_open_idx ON contact_open_items (owner_id) WHERE status = 'open';
CREATE INDEX contact_open_items_due_idx ON contact_open_items (due_at) WHERE status = 'open' AND reminded_at IS NULL;
CREATE INDEX contact_open_items_profile_idx ON contact_open_items (owner_id, profile_user_id);
CREATE INDEX contact_open_items_chat_idx ON contact_open_items (chat_id);

CREATE TABLE chat_reply_analyses (
	id bigserial PRIMARY KEY,
	owner_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	chat_id bigint NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
	through_seq bigint NOT NULL CHECK (through_seq >= 0),
	deep boolean NOT NULL DEFAULT false,
	model text NOT NULL CHECK (model ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
	-- No foreign key: informative only, like the runs.
	machine_id bigint NOT NULL,
	result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object' AND octet_length(result::text) <= 65536),
	duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms BETWEEN 0 AND 3600000),
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_reply_analyses_chat_idx ON chat_reply_analyses (owner_id, chat_id, through_seq DESC);

CREATE TABLE reply_draft_outcomes (
	id bigserial PRIMARY KEY,
	owner_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	chat_id bigint NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
	analysis_id bigint REFERENCES chat_reply_analyses (id) ON DELETE SET NULL,
	draft_index smallint NOT NULL CHECK (draft_index BETWEEN 0 AND 2),
	outcome text NOT NULL CHECK (outcome IN ('sent', 'edited', 'discarded')),
	edit_ratio real NOT NULL DEFAULT 0 CHECK (edit_ratio BETWEEN 0 AND 1),
	draft_text text NOT NULL DEFAULT '' CHECK (char_length(draft_text) <= 4000),
	sent_seq bigint NOT NULL DEFAULT 0 CHECK (sent_seq >= 0),
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX reply_draft_outcomes_draft_key ON reply_draft_outcomes (analysis_id, draft_index);
CREATE INDEX reply_draft_outcomes_owner_idx ON reply_draft_outcomes (owner_id, created_at DESC);
CREATE INDEX reply_draft_outcomes_chat_idx ON reply_draft_outcomes (owner_id, chat_id);

CREATE TABLE reply_analysis_runs (
	id bigserial PRIMARY KEY,
	owner_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	-- No foreign keys: runs are pruned and only counted.
	chat_id bigint NOT NULL,
	machine_id bigint NOT NULL,
	day date NOT NULL,
	-- The owner's chat_members.visible_from_seq when the run began: a result
	-- of a history cleared since is dropped.
	visible_from_seq bigint NOT NULL,
	opus boolean NOT NULL,
	deep boolean NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	finished_at timestamptz
);
CREATE INDEX reply_analysis_runs_owner_day_idx ON reply_analysis_runs (owner_id, day);

CREATE TABLE contact_role_suggestions (
	owner_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	role text NOT NULL CHECK (role IN ('boss', 'colleague', 'other_dept', 'family')),
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (owner_id, user_id)
);
CREATE INDEX contact_role_suggestions_user_idx ON contact_role_suggestions (user_id);

ALTER TABLE advisor_profiles
	ADD COLUMN reply_daily_cap smallint NOT NULL DEFAULT 60,
	ADD COLUMN reply_opus_cap smallint NOT NULL DEFAULT 15,
	ADD CONSTRAINT advisor_profiles_reply_caps_check
		CHECK (reply_daily_cap BETWEEN 1 AND 500 AND reply_opus_cap BETWEEN 0 AND reply_daily_cap);

ALTER TABLE machines ADD COLUMN work_credentials boolean NOT NULL DEFAULT false;

-- +goose StatementBegin
CREATE FUNCTION reply_assistant_member_forget() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM chat_reply_analyses WHERE owner_id = OLD.user_id AND chat_id = OLD.chat_id;
	DELETE FROM reply_draft_outcomes WHERE owner_id = OLD.user_id AND chat_id = OLD.chat_id;
	IF TG_OP = 'DELETE' AND OLD.hidden_from_ai THEN
		UPDATE contact_profiles SET ai_withheld = true
		WHERE owner_id = OLD.user_id AND OLD.chat_id = ANY (ai_source_chats);
	END IF;
	RETURN NULL;
END
$$;
-- +goose StatementEnd

CREATE TRIGGER chat_members_reply_assistant_hidden AFTER UPDATE OF hidden_from_ai, left_at, visible_from_seq ON chat_members
	FOR EACH ROW WHEN ((NEW.hidden_from_ai AND NOT OLD.hidden_from_ai)
		OR (NEW.left_at IS NOT NULL AND OLD.left_at IS NULL)
		OR NEW.visible_from_seq > OLD.visible_from_seq)
	EXECUTE FUNCTION reply_assistant_member_forget();

CREATE TRIGGER chat_members_reply_assistant_removed AFTER DELETE ON chat_members
	FOR EACH ROW EXECUTE FUNCTION reply_assistant_member_forget();

-- +goose StatementBegin
CREATE FUNCTION reply_assistant_user_erased() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM contact_profiles WHERE owner_id = NEW.id OR user_id = NEW.id;
	DELETE FROM contact_role_suggestions WHERE owner_id = NEW.id OR user_id = NEW.id;
	DELETE FROM chat_reply_analyses WHERE owner_id = NEW.id;
	DELETE FROM reply_draft_outcomes WHERE owner_id = NEW.id;
	DELETE FROM reply_analysis_runs WHERE owner_id = NEW.id;
	RETURN NULL;
END
$$;
-- +goose StatementEnd

CREATE TRIGGER users_erased_reply_assistant AFTER UPDATE OF deleted_at ON users
	FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
	EXECUTE FUNCTION reply_assistant_user_erased();

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TRIGGER users_erased_reply_assistant ON users;
DROP FUNCTION reply_assistant_user_erased();
DROP TRIGGER chat_members_reply_assistant_removed ON chat_members;
DROP TRIGGER chat_members_reply_assistant_hidden ON chat_members;
DROP FUNCTION reply_assistant_member_forget();
ALTER TABLE machines DROP COLUMN work_credentials;
ALTER TABLE advisor_profiles DROP CONSTRAINT advisor_profiles_reply_caps_check,
	DROP COLUMN reply_opus_cap, DROP COLUMN reply_daily_cap;
DROP TABLE contact_role_suggestions;
DROP TABLE reply_analysis_runs;
DROP TABLE reply_draft_outcomes;
DROP TABLE chat_reply_analyses;
DROP TABLE contact_open_items;
DROP TABLE contact_profiles;
