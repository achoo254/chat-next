package api_test

import (
	"strings"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kb"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
	"google.golang.org/protobuf/encoding/protojson"
)

// Search over RPC returns the caller's own documents only, with marked
// excerpts; hiding from AI is the owner's alone, and an upload can be
// hidden from the start.
func TestKBSearchAndHiddenFromAI(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	owner := ke.kbUser(t, "kbsearcher")
	other := ke.kbUser(t, "kbsearchother")
	mine := createNote(t, owner, "Cấu hình mạng", "Cấu hình mạng zrpcprobe cho máy chủ", "")
	createNote(t, other, "Của người khác", "zrpcprobe zrpcsecret", "")

	res, err := owner.kb.SearchKb(ctx, connect.NewRequest(&appv1.SearchKbRequest{Query: "cau hinh zrpcprobe", Scope: appv1.KbSearchScope_KB_SEARCH_SCOPE_ALL}))
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Msg.GetHits()) != 1 || res.Msg.GetHits()[0].GetDocument().GetId() != mine.GetId() {
		t.Fatalf("hits %v", res.Msg.GetHits())
	}
	var marked []string
	for _, p := range res.Msg.GetHits()[0].GetSnippet() {
		if p.GetMatch() {
			marked = append(marked, p.GetText())
		}
	}
	if strings.Join(marked, "|") != "Cấu|hình|zrpcprobe" {
		t.Fatalf("marked %v", marked)
	}
	res, err = owner.kb.SearchKb(ctx, connect.NewRequest(&appv1.SearchKbRequest{Query: "zrpcsecret", Scope: appv1.KbSearchScope_KB_SEARCH_SCOPE_ALL}))
	if err != nil || len(res.Msg.GetHits()) != 0 || strings.Contains(res.Msg.String(), "zrpcsecret") {
		t.Fatalf("another user's word: %v %v", res, err)
	}
	_, err = owner.kb.SearchKb(ctx, connect.NewRequest(&appv1.SearchKbRequest{Query: strings.Repeat("x ", 9)}))
	kbFails(t, err, connect.CodeInvalidArgument, "kb_invalid", "too many words")

	hidden, err := owner.kb.SetKbDocumentHiddenFromAI(ctx, connect.NewRequest(&appv1.SetKbDocumentHiddenFromAIRequest{Id: mine.GetId(), Hidden: true}))
	if err != nil || !hidden.Msg.GetDocument().GetHiddenFromAi() {
		t.Fatalf("hide: %v %v", hidden, err)
	}
	_, err = other.kb.SetKbDocumentHiddenFromAI(ctx, connect.NewRequest(&appv1.SetKbDocumentHiddenFromAIRequest{Id: mine.GetId(), Hidden: false}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "another user shows a private document")
	// Only the system collections are left (ADR 0044): the owner hides the
	// memory their AI made from AI.
	st, err := store.Open(ctx, ke.dbURL)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	svc, err := kb.New(st.Pool(), tenantID, ke.statePath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Remember(ctx, kb.Viewer{UserID: owner.userID}, kb.RememberFact{Topic: "Máy", Fact: "Dùng Mac mini."}, ""); err != nil {
		t.Fatal(err)
	}
	colls, err := owner.kb.ListKbCollections(ctx, connect.NewRequest(&appv1.ListKbCollectionsRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	memory := ""
	for _, c := range colls.Msg.GetCollections() {
		if c.GetPurpose() == kb.MemoryPurpose {
			memory = c.GetId()
		} else if c.GetParentId() == "" {
			t.Errorf("a top-level collection that is not the system's: %v", c)
		}
	}
	if memory == "" {
		t.Fatalf("collections: %v", colls)
	}
	hc, err := owner.kb.SetKbCollectionHiddenFromAI(ctx, connect.NewRequest(&appv1.SetKbCollectionHiddenFromAIRequest{Id: memory, Hidden: true}))
	if err != nil || !hc.Msg.GetCollection().GetHiddenFromAi() {
		t.Fatalf("hide collection: %v %v", hc, err)
	}
	_, err = other.kb.SetKbCollectionHiddenFromAI(ctx, connect.NewRequest(&appv1.SetKbCollectionHiddenFromAIRequest{Id: memory, Hidden: false}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "another user shows a collection")

	md := []byte("# Ghi chú\n\nzrpcupload\n")
	resp, _ := ke.putFile(t, owner, &appv1.CreateKbUploadRequest{Name: "ghi-chu.md", Size: int64(len(md)), HiddenFromAi: true}, md)
	body := readBody(t, resp)
	var up appv1.UploadKbFileResponse
	if err := protojson.Unmarshal([]byte(body), &up); err != nil {
		t.Fatalf("upload %q: %v", body, err)
	}
	if !up.GetDocument().GetHiddenFromAi() || up.GetDocument().GetFile().GetText().GetState() != "queued" {
		t.Fatalf("uploaded %v", &up)
	}
}

// Hiding a chat in Chat hides the documents saved from it from AI in the
// same change, and showing it again shows them.
func TestKBChatHideReachesKnowledgeBase(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	a := ke.kbUser(t, "kbchathider")
	b := ke.kbUser(t, "kbchatpeer")
	created, err := a.chats.CreatePrivate(ctx, connect.NewRequest(&appv1.CreatePrivateRequest{UserId: b.userID}))
	if err != nil {
		t.Fatal(err)
	}
	chatID := created.Msg.GetChat().GetId()
	sent, err := b.messages.SendMessage(ctx, connect.NewRequest(&appv1.SendMessageRequest{ChatId: chatID, Text: "Lịch họp zchathook"}))
	if err != nil {
		t.Fatal(err)
	}
	saved, err := a.kb.SaveKbFromMessage(ctx, connect.NewRequest(&appv1.SaveKbFromMessageRequest{ChatId: chatID, Seq: sent.Msg.GetMessage().GetSeq()}))
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(ctx, ke.dbURL)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reader, err := kb.New(st.Pool(), tenantID, ke.statePath)
	if err != nil {
		t.Fatal(err)
	}
	forAI := func() int {
		t.Helper()
		docs, err := reader.ForAI(ctx, kb.Viewer{UserID: a.userID}, kb.AIPathMCP, []string{saved.Msg.GetDocument().GetId()})
		if err != nil {
			t.Fatal(err)
		}
		return len(docs)
	}
	if n := forAI(); n != 1 {
		t.Fatalf("before hiding: %d", n)
	}
	for _, hidden := range []bool{true, false} {
		if _, err := a.chats.SetDialogHiddenFromAI(ctx, connect.NewRequest(&appv1.SetDialogHiddenFromAIRequest{ChatId: chatID, Hidden: hidden})); err != nil {
			t.Fatal(err)
		}
		want := 1
		if hidden {
			want = 0
		}
		if n := forAI(); n != want {
			t.Fatalf("hidden %t: %d documents for AI", hidden, n)
		}
	}
}

// Deleting a group keeps each member's last choice for the documents saved
// from it: shown stays shown, hidden stays hidden.
func TestKBDeletedChatKeepsChoice(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	a := ke.kbUser(t, "kbgroupowner")
	b := ke.kbUser(t, "kbgroupmate")
	st, err := store.Open(ctx, ke.dbURL)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reader, err := kb.New(st.Pool(), tenantID, ke.statePath)
	if err != nil {
		t.Fatal(err)
	}
	for _, hidden := range []bool{false, true} {
		group, err := a.chats.CreateGroup(ctx, connect.NewRequest(&appv1.CreateGroupRequest{Title: "Nhóm", UserIds: []int64{b.userID}}))
		if err != nil {
			t.Fatal(err)
		}
		chatID := group.Msg.GetChat().GetId()
		sent, err := a.messages.SendMessage(ctx, connect.NewRequest(&appv1.SendMessageRequest{ChatId: chatID, Text: "Biên bản zgroupkeep"}))
		if err != nil {
			t.Fatal(err)
		}
		saved, err := a.kb.SaveKbFromMessage(ctx, connect.NewRequest(&appv1.SaveKbFromMessageRequest{ChatId: chatID, Seq: sent.Msg.GetMessage().GetSeq()}))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := a.chats.SetDialogHiddenFromAI(ctx, connect.NewRequest(&appv1.SetDialogHiddenFromAIRequest{ChatId: chatID, Hidden: hidden})); err != nil {
			t.Fatal(err)
		}
		if _, err := a.chats.DeleteChat(ctx, connect.NewRequest(&appv1.DeleteChatRequest{ChatId: chatID})); err != nil {
			t.Fatal(err)
		}
		docs, err := reader.ForAI(ctx, kb.Viewer{UserID: a.userID}, kb.AIPathMCP, []string{saved.Msg.GetDocument().GetId()})
		if err != nil {
			t.Fatal(err)
		}
		if (len(docs) == 0) != hidden {
			t.Fatalf("chat hidden %t, deleted: %d documents for AI", hidden, len(docs))
		}
	}
}
