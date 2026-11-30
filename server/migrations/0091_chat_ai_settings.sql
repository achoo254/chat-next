-- The AI settings of the user and of each of their chats
-- (ReplyAssistantService.GetChatAiSettings and its neighbours).
--
-- advisor_profiles: the defaults of reply analyses: run when a private chat
-- or a group is opened, or only when asked, and which model.
-- chat_ai_settings: what differs in one chat of the user ('' follows the
-- default) and their instructions for the AI there. Any chat: instructions
-- also go to the AI panel, which chats of other apps have. Kept while the
-- chat is hidden from AI (nothing is handed to an AI then), gone with the
-- member row or once the user leaves, and with the account.
--
-- Expand-only: a new table, columns with defaults and triggers; the
-- previous binary neither reads nor writes them.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE advisor_profiles
	ADD COLUMN reply_auto_private boolean NOT NULL DEFAULT true,
	ADD COLUMN reply_auto_group boolean NOT NULL DEFAULT true,
	ADD COLUMN reply_model text NOT NULL DEFAULT 'auto'
		CONSTRAINT advisor_profiles_reply_model_check CHECK (reply_model IN ('auto', 'sonnet', 'opus'));

CREATE TABLE chat_ai_settings (
	owner_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	chat_id bigint NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
	reply_trigger text NOT NULL DEFAULT '' CHECK (reply_trigger IN ('', 'open', 'manual')),
	reply_model text NOT NULL DEFAULT '' CHECK (reply_model IN ('', 'auto', 'sonnet', 'opus')),
	instructions text NOT NULL DEFAULT '' CHECK (char_length(instructions) <= 2000),
	updated_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (owner_id, chat_id)
);
CREATE INDEX chat_ai_settings_chat_idx ON chat_ai_settings (chat_id);

-- +goose StatementBegin
CREATE FUNCTION chat_ai_settings_member_gone() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM chat_ai_settings WHERE owner_id = OLD.user_id AND chat_id = OLD.chat_id;
	RETURN NULL;
END
$$;
-- +goose StatementEnd

CREATE TRIGGER chat_members_ai_settings_left AFTER UPDATE OF left_at ON chat_members
	FOR EACH ROW WHEN (NEW.left_at IS NOT NULL AND OLD.left_at IS NULL)
	EXECUTE FUNCTION chat_ai_settings_member_gone();

CREATE TRIGGER chat_members_ai_settings_removed AFTER DELETE ON chat_members
	FOR EACH ROW EXECUTE FUNCTION chat_ai_settings_member_gone();

-- +goose StatementBegin
CREATE FUNCTION chat_ai_settings_user_erased() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM chat_ai_settings WHERE owner_id = NEW.id;
	RETURN NULL;
END
$$;
-- +goose StatementEnd

CREATE TRIGGER users_erased_chat_ai_settings AFTER UPDATE OF deleted_at ON users
	FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
	EXECUTE FUNCTION chat_ai_settings_user_erased();

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TRIGGER users_erased_chat_ai_settings ON users;
DROP FUNCTION chat_ai_settings_user_erased();
DROP TRIGGER chat_members_ai_settings_removed ON chat_members;
DROP TRIGGER chat_members_ai_settings_left ON chat_members;
DROP FUNCTION chat_ai_settings_member_gone();
DROP TABLE chat_ai_settings;
ALTER TABLE advisor_profiles DROP COLUMN reply_model, DROP COLUMN reply_auto_group, DROP COLUMN reply_auto_private;
