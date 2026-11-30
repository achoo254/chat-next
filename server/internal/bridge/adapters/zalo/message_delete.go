package zalo

import (
	"context"
	"encoding/json"

	"app.local/server/internal/bridge"
)

// msgTypeDelete is how Zalo tells the account's other devices that messages were
// deleted for the owner only (also how a file of My Documents is deleted): an
// ordinary message event whose content lists the messages. Seen on a real account
// (30/11/2026) as a message without an object for content; the fields of the list
// are the ones several independent Zalo clients read.
const msgTypeDelete = "chat.delete"

// deletedEntry names one deleted message. GlobalDelMsgID may be 0, the client id
// then being the only name. Type 1 (1-1) and 3 (group) are one message; by one
// client's account 2 and 4 delete the whole conversation up to the message named.
// Only the message named is removed here, which is right either way and never
// clears a chat on a meaning not proven.
type deletedEntry struct {
	Type           looseString `json:"type"`
	GlobalDelMsgID looseString `json:"globalDelMsgId"`
	ClientDelMsgID looseString `json:"clientDelMsgId"`
}

// readDeleted reads the list of a chat.delete message.
func readDeleted(content json.RawMessage) ([]deletedEntry, error) {
	var entries []deletedEntry
	err := json.Unmarshal(unquoted(content), &entries)
	return entries, err
}

// deliverDeleteForMe hands the engine the messages of conv a chat.delete names; the
// event itself is never a message.
func (a *Adapter) deliverDeleteForMe(ctx context.Context, heard *heardAccount, conv string, ev wireEvent, out chan<- bridge.Event) error {
	entries, err := readDeleted(ev.Content)
	d := bridge.Delete{Conversation: conv, ForMe: true}
	var types []string
	for _, e := range entries {
		if len(types) < 5 {
			types = append(types, safeCode(string(e.Type)))
		}
		if id := usableID(e.GlobalDelMsgID); id != "" {
			d.IDs = append(d.IDs, id)
		} else if cli := usableID(e.ClientDelMsgID); cli != "" {
			if id := heard.messageByClientID(cli); id != "" {
				d.IDs = append(d.IDs, id)
			} else {
				d.ClientIDs = append(d.ClientIDs, cli)
			}
		}
	}
	a.logger.Info("zalo delete for me", "entries", len(entries), "readable", err == nil, "types", types,
		"by_id", len(d.IDs), "by_client_id", len(d.ClientIDs))
	if len(d.IDs) == 0 && len(d.ClientIDs) == 0 {
		return nil
	}
	for _, id := range d.IDs {
		heard.forget(conv, id)
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case out <- bridge.Event{Delete: &d}:
		return nil
	}
}
