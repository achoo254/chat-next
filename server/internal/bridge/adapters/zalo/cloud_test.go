package zalo

import (
	"testing"

	"app.local/server/internal/bridge"
)

func TestTheStorageConversationIsTheOneTheLoginNamed(t *testing.T) {
	closed := `{"ev":"listener","state":"closed","code":1006}`
	cases := map[string]struct{ line, want string }{
		"named":   {`{"ev":"account","uid":"999","cloudId":"1098"}`, "1098"},
		"unknown": {`{"ev":"account","uid":"999","cloudId":""}`, ""},
		"other":   {`{"ev":"account","uid":"1234","cloudId":"1098"}`, ""}, // another account's login says nothing about this one
	}
	for name, c := range cases {
		a, _ := newTestAdapter(t, &fakeRunner{script: scriptedSession(t, []string{c.line, connectedLine, closed}, false)})
		if _, err := runSubscribe(t, a, testAccount); err == nil {
			t.Errorf("%s: the subscription ended without an error", name)
		}
		if got := a.CloudConversation(testAccount); got != c.want {
			t.Errorf("%s: conversation = %q, want %q", name, got, c.want)
		}
		if got := a.CloudConversation(bridge.Account{ID: "8"}); got != "" {
			t.Errorf("%s: another account got %q", name, got)
		}
	}
}
