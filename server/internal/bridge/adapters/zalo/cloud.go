package zalo

import "app.local/server/internal/bridge"

var _ bridge.CloudReader = (*Adapter)(nil)

// CloudConversation implements bridge.CloudReader: the conversation Zalo named at the
// last login of this process ("My Documents"). Messages kept there are 1-1 messages to
// its id, so it is the id of the conversation in Chat too.
func (a *Adapter) CloudConversation(acct bridge.Account) string {
	h := a.heardFor(acct.ID)
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.cloud
}

// rememberCloud keeps the storage conversation Zalo named; an unusable id changes nothing.
func (h *heardAccount) rememberCloud(id string) {
	if !zaloID.MatchString(id) {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.cloud = id
}
