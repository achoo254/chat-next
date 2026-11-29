-- A forum is read per topic: its inbox level goes once every topic is read to
-- its newest message of someone else. Until now a forum's level followed the
-- chat-wide read position, which a read of one topic (here or in the other
-- app) may leave behind or push ahead, so a forum could keep a level with
-- nothing unread, or get one after every topic was read. This puts those
-- levels back to none, as the server now does when such a read happens. Only
-- the few rows with a level are visited (chat_members_inbox_level_idx).
--
-- Data only: no schema change, and the previous binary reads the same values.
-- Down changes nothing: a level cleared here was a level of a read chat.

-- +goose Up

SET LOCAL lock_timeout = '5s';

UPDATE chat_members m SET inbox_level = 'none', inbox_level_at = now()
FROM chats c
WHERE m.inbox_level <> 'none' AND c.id = m.chat_id AND c.forum AND NOT m.unread_mark
	AND NOT EXISTS (
		SELECT 1 FROM forum_topics t
		LEFT JOIN chat_read_states r ON r.chat_id = t.chat_id AND r.user_id = m.user_id AND r.topic_id = t.id
		WHERE t.chat_id = m.chat_id
			AND t.top_seq > greatest(coalesce(r.read_inbox_max_seq, 0), m.joined_seq, m.visible_from_seq - 1)
			AND EXISTS (
				SELECT 1 FROM messages msg
				WHERE msg.chat_id = t.chat_id AND msg.topic_id = t.id AND msg.from_id <> m.user_id AND msg.deleted_at IS NULL
					AND msg.seq > greatest(coalesce(r.read_inbox_max_seq, 0), m.joined_seq, m.visible_from_seq - 1)
					AND NOT EXISTS (SELECT 1 FROM user_hidden_messages h WHERE h.user_id = m.user_id AND h.chat_id = msg.chat_id AND h.seq = msg.seq)));

-- +goose Down

SELECT 1;
