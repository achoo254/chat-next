-- Hiding a chat from AI, leaving it or clearing it also forgets what the
-- runs of that member in the chat were handed (0094), and the profiles a
-- deleted hidden chat wrote are locked in the order of their people, as
-- everything that locks several does.
--
-- Rows of reply_run_contexts held by someone else are skipped, never waited
-- for: the previous binary locks its run before the chat, so waiting here
-- with the chat locked would be a deadlock. This only replaces the function of the
-- triggers of 0087, so it locks no table.

-- +goose Up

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

-- +goose Down

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION reply_assistant_member_forget() RETURNS trigger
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
