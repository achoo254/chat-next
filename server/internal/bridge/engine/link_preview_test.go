package engine_test

import (
	"context"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"google.golang.org/protobuf/proto"
)

// previewOf is the link preview Chat stores for the copy of the other app's message ext.
func (e *env) previewOf(chatID int64, ext string) *appv1.LinkPreview {
	e.t.Helper()
	var raw []byte
	if err := e.st.Pool().QueryRow(context.Background(), `
		SELECT m.content FROM messages m JOIN external_messages x ON x.chat_id = m.chat_id AND x.seq = m.seq
		WHERE m.chat_id = $1 AND x.external_msg_id = $2`, chatID, ext).Scan(&raw); err != nil {
		e.t.Fatal(err)
	}
	var m appv1.Message
	if err := proto.Unmarshal(raw, &m); err != nil {
		e.t.Fatal(err)
	}
	return m.GetLinkPreview()
}

func TestTheOtherAppsLinkPreviewComesWithTheMessageAndFollowsItsEdits(t *testing.T) {
	e := newEnv(t)
	conv := e.group("g1")
	withPreview := e.msg("1", lan, "xem https://hoandat.com", 0)
	withPreview.Preview = &bridge.LinkPreview{URL: "https://hoandat.com/", SiteName: "hoandat", Title: "Trang chủ", Description: "Hệ sinh thái"}
	unsafe := e.msg("2", lan, "xem cái này", 1)
	unsafe.Preview = &bridge.LinkPreview{URL: "javascript:alert(1)", Title: "bẫy"}
	e.fake.AddHistory("g1", withPreview, unsafe)
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"xem https://hoandat.com", "xem cái này"})

	got := e.previewOf(chatID, "1")
	want := &appv1.LinkPreview{Url: "https://hoandat.com/", SiteName: "hoandat", Title: "Trang chủ", Description: "Hệ sinh thái"}
	if !proto.Equal(got, want) {
		t.Fatalf("preview = %v, want %v", got, want)
	}
	if got := e.previewOf(chatID, "2"); got != nil {
		t.Fatalf("a preview of a link Chat does not open was kept: %v", got)
	}

	// The link is edited out in the other app: the preview goes with it.
	edited := e.msg("1", lan, "thôi bỏ link", 0)
	edited.Version = 2
	e.fake.Push(bridge.Event{Edit: &bridge.Edit{Message: edited}})
	e.waitTexts(chatID, []string{"thôi bỏ link", "xem cái này"})
	if got := e.previewOf(chatID, "1"); got != nil {
		t.Fatalf("preview after the link was edited out = %v, want none", got)
	}
}
