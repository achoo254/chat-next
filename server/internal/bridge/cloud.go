package bridge

// CloudReader is implemented by an adapter of an app that gives each account a
// conversation with itself to keep files in (Zalo's "My Documents"). The engine
// pins the chat of that conversation once and keeps it above the other pins.
type CloudReader interface {
	// CloudConversation is the id of that conversation, "" while it is not known
	// (the account has not connected yet). It makes no request.
	CloudConversation(acct Account) string
}
