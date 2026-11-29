-- "Xếp hộp thư bằng AI" (AdvisorProfile.inbox_triage): one machine of the user
-- that keeps an Advisor key has Jev level the new messages of the user's
-- Telegram and Zalo chats (chat_members.inbox_level). Off by default: the
-- messages go out to TypeSafe only once the user turns it on.
--
-- Expand-only: a new column with a default; the previous binary neither reads nor writes it.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE advisor_profiles ADD COLUMN inbox_triage boolean NOT NULL DEFAULT false;

-- +goose Down

SET LOCAL lock_timeout = '5s';

ALTER TABLE advisor_profiles DROP COLUMN inbox_triage;
