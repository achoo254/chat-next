-- The reply assistant's analysis card is gone (ADR 0046): drafts are made in
-- a chat's AI panel. Its runs, stored analyses, run contexts, open items and
-- their reminders, role suggestions, draft outcomes, cap warnings, the daily
-- caps and per-chat triggers and models go. Contact profiles and the chats'
-- AI instructions stay; erasing an account still removes the profiles, and
-- a hidden chat's member row removed still withholds the AI fields it wrote.
--
-- Contract: nothing in the server reads or writes what this drops. The data
-- was dumped on the server before this ran (reply-analysis-retired-*.dump);
-- going down recreates the tables empty.

-- +goose Up

SET LOCAL lock_timeout = '5s';

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION reply_assistant_member_forget() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'DELETE' AND OLD.hidden_from_ai THEN
		PERFORM 1 FROM contact_profiles
		WHERE owner_id = OLD.user_id AND OLD.chat_id = ANY (ai_source_chats)
		ORDER BY user_id FOR NO KEY UPDATE;
		UPDATE contact_profiles SET ai_withheld = true
		WHERE owner_id = OLD.user_id AND OLD.chat_id = ANY (ai_source_chats);
	END IF;
	RETURN NULL;
END
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION reply_assistant_user_erased() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM contact_profiles WHERE owner_id = NEW.id OR user_id = NEW.id;
	RETURN NULL;
END
$$;
-- +goose StatementEnd

-- Hiding, leaving or clearing a chat only forgot analyses.
DROP TRIGGER chat_members_reply_assistant_hidden ON chat_members;
DROP TRIGGER users_erased_reply_cap_warnings ON users;
DROP FUNCTION reply_cap_warnings_user_erased();

DROP TABLE reply_run_contexts, reply_draft_outcomes, chat_reply_analyses, reply_analysis_runs,
	contact_open_items, contact_role_suggestions, reply_cap_warnings;
DROP FUNCTION reply_run_contexts_expire();
DROP FUNCTION reply_run_finished();

ALTER TABLE advisor_profiles DROP COLUMN reply_daily_cap, DROP COLUMN reply_opus_cap,
	DROP COLUMN reply_auto_private, DROP COLUMN reply_auto_group, DROP COLUMN reply_model;
-- A chat's row now holds its instructions only.
DELETE FROM chat_ai_settings WHERE instructions = '';
ALTER TABLE chat_ai_settings DROP COLUMN reply_trigger, DROP COLUMN reply_model;

-- +goose Down

SET LOCAL lock_timeout = '5s';

ALTER TABLE chat_ai_settings
	ADD COLUMN reply_trigger text NOT NULL DEFAULT '' CHECK (reply_trigger IN ('', 'open', 'manual')),
	ADD COLUMN reply_model text NOT NULL DEFAULT '' CHECK (reply_model IN ('', 'auto', 'sonnet', 'opus'));
ALTER TABLE advisor_profiles
	ADD COLUMN reply_daily_cap smallint NOT NULL DEFAULT 60,
	ADD COLUMN reply_opus_cap smallint NOT NULL DEFAULT 15,
	ADD CONSTRAINT advisor_profiles_reply_caps_check
		CHECK (reply_daily_cap BETWEEN 1 AND 500 AND reply_opus_cap BETWEEN 0 AND reply_daily_cap),
	ADD COLUMN reply_auto_private boolean NOT NULL DEFAULT true,
	ADD COLUMN reply_auto_group boolean NOT NULL DEFAULT true,
	ADD COLUMN reply_model text NOT NULL DEFAULT 'auto'
		CONSTRAINT advisor_profiles_reply_model_check CHECK (reply_model IN ('auto', 'sonnet', 'opus'));

CREATE TABLE chat_reply_analyses (
	id bigserial PRIMARY KEY,
	owner_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	chat_id bigint NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
	through_seq bigint NOT NULL CHECK (through_seq >= 0),
	deep boolean NOT NULL DEFAULT false,
	model text NOT NULL CHECK (model ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
	machine_id bigint NOT NULL,
	result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object' AND octet_length(result::text) <= 65536),
	duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms BETWEEN 0 AND 3600000),
	created_at timestamptz NOT NULL DEFAULT now(),
	name_marks boolean NOT NULL DEFAULT false,
	unread_after_seq bigint NOT NULL DEFAULT 0,
	unread_before_seq bigint NOT NULL DEFAULT 0
);
CREATE INDEX chat_reply_analyses_chat_idx ON chat_reply_analyses (owner_id, chat_id, through_seq DESC);

CREATE TABLE contact_open_items (
	id bigserial PRIMARY KEY,
	owner_id bigint NOT NULL,
	profile_user_id bigint NOT NULL,
	chat_id bigint NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
	text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 500),
	direction text NOT NULL CHECK (direction IN ('owner_owes', 'they_owe')),
	due_at timestamptz,
	status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed')),
	source_analysis_id bigint,
	reminded_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	name_marks boolean NOT NULL DEFAULT false,
	name_refs bigint[] NOT NULL DEFAULT '{}',
	visible_from_seq bigint,
	closed_at timestamptz,
	remind_batch bigint,
	remind_claimed_at timestamptz,
	remind_due_at timestamptz,
	FOREIGN KEY (owner_id, profile_user_id) REFERENCES contact_profiles (owner_id, user_id) ON DELETE CASCADE
);
CREATE SEQUENCE contact_open_items_remind_batch_seq OWNED BY contact_open_items.remind_batch;
CREATE INDEX contact_open_items_chat_idx ON contact_open_items (chat_id);
CREATE INDEX contact_open_items_due_idx ON contact_open_items (due_at) WHERE status = 'open' AND reminded_at IS NULL;
CREATE INDEX contact_open_items_owner_open_idx ON contact_open_items (owner_id) WHERE status = 'open';
CREATE INDEX contact_open_items_profile_idx ON contact_open_items (owner_id, profile_user_id);
CREATE INDEX contact_open_items_remind_batch_idx ON contact_open_items (remind_batch) WHERE remind_batch IS NOT NULL;

CREATE TABLE contact_role_suggestions (
	owner_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	role text NOT NULL CHECK (role IN ('boss', 'colleague', 'other_dept', 'family')),
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (owner_id, user_id)
);
CREATE INDEX contact_role_suggestions_user_idx ON contact_role_suggestions (user_id);

CREATE TABLE reply_analysis_runs (
	id bigserial PRIMARY KEY,
	owner_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	chat_id bigint NOT NULL,
	machine_id bigint NOT NULL,
	day date NOT NULL,
	visible_from_seq bigint NOT NULL,
	opus boolean NOT NULL,
	deep boolean NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	finished_at timestamptz,
	has_context boolean NOT NULL DEFAULT false
);
CREATE INDEX reply_analysis_runs_owner_day_idx ON reply_analysis_runs (owner_id, day);

CREATE TABLE reply_cap_warnings (
	owner_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	day date NOT NULL,
	cap text NOT NULL CHECK (cap IN ('daily', 'opus')),
	percent smallint NOT NULL CHECK (percent IN (80, 100)),
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (owner_id, day, cap, percent)
);
CREATE INDEX reply_cap_warnings_day_idx ON reply_cap_warnings (day);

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
CREATE INDEX reply_draft_outcomes_chat_idx ON reply_draft_outcomes (owner_id, chat_id);
CREATE UNIQUE INDEX reply_draft_outcomes_draft_key ON reply_draft_outcomes (analysis_id, draft_index);
CREATE INDEX reply_draft_outcomes_owner_idx ON reply_draft_outcomes (owner_id, created_at DESC);

CREATE TABLE reply_run_contexts (
	run_id bigint PRIMARY KEY REFERENCES reply_analysis_runs (id) ON DELETE CASCADE,
	owner_id bigint NOT NULL,
	chat_id bigint NOT NULL,
	expires_at timestamptz NOT NULL,
	profiles jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(profiles) = 'object'),
	name_marks boolean NOT NULL DEFAULT false,
	name_marks_key text NOT NULL DEFAULT '',
	people bigint[] NOT NULL DEFAULT '{}',
	ref_people bigint[] NOT NULL DEFAULT '{}',
	sent_items jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(sent_items) = 'array'),
	through_seq bigint,
	unread_after_seq bigint NOT NULL DEFAULT 0,
	unread_before_seq bigint NOT NULL DEFAULT 0
);
CREATE INDEX reply_run_contexts_expires_idx ON reply_run_contexts (expires_at);
CREATE INDEX reply_run_contexts_owner_chat_idx ON reply_run_contexts (owner_id, chat_id);

-- +goose StatementBegin
CREATE FUNCTION reply_run_contexts_expire() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	WITH gone AS MATERIALIZED (
		SELECT run_id FROM reply_run_contexts WHERE expires_at <= clock_timestamp()
		ORDER BY run_id LIMIT 100 FOR UPDATE SKIP LOCKED)
	DELETE FROM reply_run_contexts c USING gone WHERE c.run_id = gone.run_id;
	RETURN NULL;
END
$$;
-- +goose StatementEnd
CREATE TRIGGER reply_analysis_runs_expire_contexts AFTER INSERT ON reply_analysis_runs
	FOR EACH STATEMENT EXECUTE FUNCTION reply_run_contexts_expire();

-- +goose StatementBegin
CREATE FUNCTION reply_run_finished() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM reply_run_contexts WHERE run_id = NEW.id;
	RETURN NULL;
END
$$;
-- +goose StatementEnd
CREATE TRIGGER reply_analysis_runs_finished AFTER UPDATE OF finished_at ON reply_analysis_runs
	FOR EACH ROW WHEN (NEW.finished_at IS NOT NULL AND OLD.finished_at IS NULL)
	EXECUTE FUNCTION reply_run_finished();

-- +goose StatementBegin
CREATE FUNCTION reply_cap_warnings_user_erased() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM reply_cap_warnings WHERE owner_id = NEW.id;
	RETURN NULL;
END
$$;
-- +goose StatementEnd
CREATE TRIGGER users_erased_reply_cap_warnings AFTER UPDATE OF deleted_at ON users
	FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
	EXECUTE FUNCTION reply_cap_warnings_user_erased();

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION reply_assistant_user_erased() RETURNS trigger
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

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION reply_assistant_member_forget() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM chat_reply_analyses WHERE owner_id = OLD.user_id AND chat_id = OLD.chat_id;
	DELETE FROM reply_draft_outcomes WHERE owner_id = OLD.user_id AND chat_id = OLD.chat_id;
	WITH gone AS MATERIALIZED (
		SELECT run_id FROM reply_run_contexts WHERE owner_id = OLD.user_id AND chat_id = OLD.chat_id
		ORDER BY run_id FOR UPDATE SKIP LOCKED)
	DELETE FROM reply_run_contexts c USING gone WHERE c.run_id = gone.run_id;
	IF TG_OP = 'DELETE' AND OLD.hidden_from_ai THEN
		PERFORM 1 FROM contact_profiles
		WHERE owner_id = OLD.user_id AND OLD.chat_id = ANY (ai_source_chats)
		ORDER BY user_id FOR NO KEY UPDATE;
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
