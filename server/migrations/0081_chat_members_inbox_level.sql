-- Chat inbox: how much a chat needs an answer from a member, as the member's
-- machine had Jev level its newest messages (MachineAgentService
-- .SetChatInboxLevel): 'now', 'later', 'info', or 'none' when not levelled
-- and again once the member read the chat to its newest message or wrote in
-- it. inbox_level_at is when it last changed. The server holds no AI key and
-- keeps no message text here: only the level.
--
-- No transaction: the columns are added on their own (a short lock, the
-- defaults need no rewrite); the check is added NOT VALID (no scan under
-- the lock) and validated on its own (the scan takes a lock that lets writes
-- go on); the index is built CONCURRENTLY so writes to chat_members never
-- wait for it. Each step can run again after a failure.
--
-- Expand-only: the previous binary neither reads nor writes the columns.

-- +goose NO TRANSACTION

-- +goose Up

SET lock_timeout = '5s';

ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS inbox_level text NOT NULL DEFAULT 'none';
ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS inbox_level_at timestamptz;

ALTER TABLE chat_members DROP CONSTRAINT IF EXISTS chat_members_inbox_level_check;
ALTER TABLE chat_members ADD CONSTRAINT chat_members_inbox_level_check
	CHECK (inbox_level IN ('none', 'now', 'later', 'info')) NOT VALID;
ALTER TABLE chat_members VALIDATE CONSTRAINT chat_members_inbox_level_check;

-- The chats a member has levelled (few rows, so a small index).
-- A build that failed half way leaves an invalid index: drop it first.
DROP INDEX CONCURRENTLY IF EXISTS chat_members_inbox_level_idx;
CREATE INDEX CONCURRENTLY chat_members_inbox_level_idx ON chat_members (user_id, chat_id) WHERE inbox_level <> 'none';

RESET lock_timeout;

-- +goose Down

SET lock_timeout = '5s';

DROP INDEX CONCURRENTLY IF EXISTS chat_members_inbox_level_idx;
ALTER TABLE chat_members DROP CONSTRAINT IF EXISTS chat_members_inbox_level_check;
ALTER TABLE chat_members DROP COLUMN IF EXISTS inbox_level_at;
ALTER TABLE chat_members DROP COLUMN IF EXISTS inbox_level;

RESET lock_timeout;
