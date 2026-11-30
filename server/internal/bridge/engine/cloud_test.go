package engine_test

import (
	"context"
	"testing"
	"time"

	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/contracttest"
)

// plainFake hides every optional interface of the fake app, so its state of a chat
// (bridge.DialogReader) does not take the pin back.
type plainFake struct{ bridge.Adapter }

// cloudFake is an app that names the account's storage conversation.
type cloudFake struct {
	plainFake
	conv string
}

func (f *cloudFake) CloudConversation(bridge.Account) string { return f.conv }

func newCloudFake(f *contracttest.Fake, conv string) *cloudFake {
	return &cloudFake{plainFake: plainFake{f}, conv: conv}
}

func TestTheStorageChatIsPinnedOnceAndAnUnpinIsKept(t *testing.T) {
	e := newEnv(t)
	e.adapter = newCloudFake(e.fake, "dm1")
	conv := bridge.Conversation{ID: "dm1", Kind: bridge.ConvPrivate, Peer: &lan}
	e.fake.AddConversation(conv)
	e.fake.AddHistory("dm1", e.msg("1", lan, "chào", 0))
	chatID := e.enable(conv, 100)
	e.waitOwner(chatID, func(s ownerState) bool { return s.pinned }, "the storage chat was not pinned")
	if _, err := e.chat.SetDialogPinned(context.Background(), e.owner, chatID, false); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond) // many looks at 30 ms
	if e.ownerState(chatID).pinned {
		t.Fatal("the chat was pinned again after the owner unpinned it")
	}
}
