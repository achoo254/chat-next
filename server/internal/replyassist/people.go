package replyassist

import "context"

// Who AI may be told of by name. One rule for every run, with or without
// name marks, for the reminders (the AI may read the chat they are written
// in) and for the notice on the owner's card. What a message says changes
// nothing in it.
//
// The owner hides a person by hiding their chat with them. A text naming
// someone who may not be named is withheld whole, with the ids in it:
// blanking one name would leave what the text says of them.

// openChats is the owner's ($1) Telegram chats AI may read, in tenant $2:
// they are in it, did not hide it, and their own bridge account syncs it.
const openChats = `
	SELECT c.id, c.last_seq, m.visible_from_seq FROM chat_members m JOIN chats c ON c.id = m.chat_id
	WHERE m.user_id = $1 AND m.left_at IS NULL AND m.banned_at IS NULL AND NOT m.hidden_from_ai
		AND c.tenant_id = $2 AND c.deleted_at IS NULL
		AND EXISTS (SELECT 1 FROM external_chats x JOIN external_accounts a ON a.id = x.account_id
			WHERE x.chat_id = c.id AND a.owner_id = $1 AND a.source = 'telegram')`

// nameable are the people AI may be told of by name.
type nameable map[int64]bool

// all reports whether AI may read a text naming people.
func (n nameable) all(people []int64) bool {
	for _, id := range people {
		if !n[id] {
			return false
		}
	}
	return true
}

// nameableForAI returns which of ids AI may be told of by name while it
// works on chatID (0: none, for what any chat's AI may read): the owner,
// and a person who still exists and
//
//   - is a member of chatID now, or
//   - ever was in a chat of openChats with the owner, unless their private
//     chat was deleted, hidden from AI or left. A private chat whose history
//     was cleared hides no one.
//
// An id that does not exist is not returned. Read after the texts, so that
// a chat hidden since they were read counts.
func (s *Service) nameableForAI(ctx context.Context, q querier, owner, chatID int64, ids []int64) (nameable, error) {
	if len(ids) == 0 {
		return nameable{}, nil
	}
	return idSet(ctx, q, "people AI may be told of", `
		WITH open_chats AS MATERIALIZED (`+openChats+`)
		SELECT u.id FROM users u WHERE u.id = ANY($3) AND u.tenant_id = $2 AND (u.id = $1 OR u.deleted_at IS NULL AND (
			EXISTS (SELECT 1 FROM open_chats o JOIN chat_members y ON y.chat_id = o.id AND y.user_id = u.id
				WHERE o.id = $4 AND y.left_at IS NULL AND y.banned_at IS NULL)
			OR EXISTS (SELECT 1 FROM open_chats o JOIN chat_members y ON y.chat_id = o.id AND y.user_id = u.id)
				AND NOT EXISTS (
					SELECT 1 FROM private_chats p JOIN chats c ON c.id = p.chat_id
					LEFT JOIN chat_members m ON m.chat_id = p.chat_id AND m.user_id = $1
					WHERE p.tenant_id = $2 AND p.user_low = least($1, u.id) AND p.user_high = greatest($1, u.id)
						AND (c.deleted_at IS NOT NULL OR m.user_id IS NULL OR m.left_at IS NOT NULL
							OR m.banned_at IS NOT NULL OR m.hidden_from_ai))))`,
		owner, s.tenantID, ids, chatID)
}
