package kb

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

func docIDs(docs []Document) []string {
	out := []string{}
	for _, d := range docs {
		out = append(out, d.ID)
	}
	return out
}

// What AI may not read is out of every AI read: hidden documents, those in
// a hidden collection, another user's private ones, and memory topics the
// memory settings withhold.
func TestAIReadsLeaveOutWhatAIMayNotRead(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	shown := f.doc(f.owner, "Shown zebra", "zebra shown")
	hidden := f.doc(f.owner, "Hidden zebra", "zebra hidden")
	if _, err := f.svc.SetDocumentHiddenFromAI(ctx, me, hidden.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	secretColl, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "Riêng"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetCollectionHiddenFromAI(ctx, me, secretColl.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	inHidden, err := f.svc.CreateDocument(ctx, me, NewDocument{Title: "In hidden zebra", Markdown: "zebra", Kind: "note", Lang: "vi", CollectionID: secretColl.ID}, "")
	if err != nil {
		t.Fatal(err)
	}
	theirs := f.doc(f.other, "Their zebra", "zebra theirs")
	sensitive := f.topic(f.owner, "Sức khoẻ", "- 2026-11-01: zebra health", "sensitive")

	docs, err := f.svc.ForAI(ctx, me, AIPathMCP, []string{shown.ID, hidden.ID, inHidden.ID, theirs.ID, sensitive.ID})
	if err != nil {
		t.Fatal(err)
	}
	if len(docs) != 1 || docs[0].ID != shown.ID || docs[0].Text != "zebra shown" || docs[0].Kind != "note" {
		t.Fatalf("ForAI %+v, want only the shown note", docs)
	}
	page, err := f.svc.SearchForAI(ctx, me, AIPathMCP, SearchRequest{Query: "zebra", Scope: SearchAll})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Hits) != 1 || page.Hits[0].Document.ID != shown.ID {
		t.Fatalf("search hits %+v", page.Hits)
	}
	list, err := f.svc.ListForAI(ctx, me, AIPathMCP, AIListFilter{})
	if err != nil {
		t.Fatal(err)
	}
	if got := docIDs(list.Documents); !slices.Equal(got, []string{shown.ID}) {
		t.Fatalf("list %v, want only %s", got, shown.ID)
	}
	colls, err := f.svc.CollectionsForAI(ctx, me, AIPathMCP)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range colls {
		if c.ID == secretColl.ID {
			t.Fatal("a collection hidden from AI is listed")
		}
	}

	// Sensitive topics come back once the user lets them; a paused memory
	// hides every topic.
	on := true
	if _, err := f.svc.SetMemorySettings(ctx, me, MemorySettingsChange{Sensitive: &on}, ""); err != nil {
		t.Fatal(err)
	}
	if docs, _ := f.svc.ForAI(ctx, me, AIPathMCP, []string{sensitive.ID}); len(docs) != 1 {
		t.Fatalf("a sensitive topic with sensitive on: %+v", docs)
	}
	if _, err := f.svc.SetMemorySettings(ctx, me, MemorySettingsChange{Paused: &on}, ""); err != nil {
		t.Fatal(err)
	}
	if docs, _ := f.svc.ForAI(ctx, me, AIPathMCP, []string{sensitive.ID}); len(docs) != 0 {
		t.Fatalf("a topic of a paused memory: %+v", docs)
	}
	m, err := f.svc.MemoryForAI(ctx, me, AIPathMCP, 0)
	if err != nil || !m.Paused || len(m.Topics) != 0 {
		t.Fatalf("paused memory index %+v %v", m, err)
	}
}

func TestAIListFilters(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	coll, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "Dự án"}, "")
	if err != nil {
		t.Fatal(err)
	}
	a := f.doc(f.owner, "A", "a")
	if _, err := f.svc.SetTags(ctx, me, a.ID, []string{"Việc"}, ""); err != nil {
		t.Fatal(err)
	}
	f.clock = f.clock.Add(time.Hour)
	b, err := f.svc.CreateDocument(ctx, me, NewDocument{Title: "B", Markdown: "b", Kind: "process", Lang: "vi", Scope: ScopeLibrary, CollectionID: coll.ID}, "")
	if err != nil {
		t.Fatal(err)
	}
	gone := f.doc(f.owner, "Gone", "g")
	if _, err := f.svc.TrashDocument(ctx, me, gone.ID, ""); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name string
		f    AIListFilter
		want []string
	}{
		{"collection", AIListFilter{CollectionID: coll.ID}, []string{b.ID}},
		{"tag, case aside", AIListFilter{Tag: "việc"}, []string{a.ID}},
		{"kind", AIListFilter{Kind: "process"}, []string{b.ID}},
		{"scope", AIListFilter{Scope: ScopeLibrary}, []string{b.ID}},
		{"updated before", AIListFilter{UpdatedBefore: testClock.Add(30 * time.Minute)}, []string{a.ID}},
		{"trash", AIListFilter{InTrash: true}, []string{gone.ID}},
	}
	for _, c := range cases {
		list, err := f.svc.ListForAI(ctx, me, AIPathMCP, c.f)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if got := docIDs(list.Documents); !slices.Equal(got, c.want) {
			t.Fatalf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	page, err := f.svc.ListForAI(ctx, me, AIPathMCP, AIListFilter{Limit: 1})
	if err != nil || len(page.Documents) != 1 || page.NextOffset != 1 {
		t.Fatalf("first page %+v %v", page, err)
	}
}

// AI writes nothing it may not read and nothing of another user.
func TestAIWritesTouchOnlyWhatAIMayRead(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	hidden := f.doc(f.owner, "Hidden", "h")
	if _, err := f.svc.SetDocumentHiddenFromAI(ctx, me, hidden.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	_, err := f.svc.SetTagsForAI(ctx, me, hidden.ID, []string{"x"}, "")
	isErr(t, err, ErrNotFound, "tags of a hidden document")
	_, err = f.svc.TrashForAI(ctx, me, hidden.ID, "")
	isErr(t, err, ErrNotFound, "trash a hidden document")
	_, err = f.svc.EditForAI(ctx, me, hidden.ID, Edit{BaseVersion: 1, Title: "Hidden", Markdown: "new"}, "")
	isErr(t, err, ErrNotFound, "edit a hidden document")

	coll, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "Kín"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetCollectionHiddenFromAI(ctx, me, coll.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	plain := f.doc(f.owner, "Plain", "p")
	_, err = f.svc.MoveForAI(ctx, me, plain.ID, Placement{CollectionID: coll.ID}, "")
	isErr(t, err, ErrNotFound, "move into a hidden collection")
	if d := f.reloadDoc(plain.ID); d.CollectionID != "" {
		t.Fatal("the refused move moved the document")
	}
	before := f.count(`SELECT count(*) FROM kb.documents`)
	_, err = f.svc.CreateForAI(ctx, me, NewDocument{Title: "N", Markdown: "n", Kind: "note", Lang: "vi", CollectionID: coll.ID}, "")
	isErr(t, err, ErrNotFound, "create in a hidden collection")
	if f.count(`SELECT count(*) FROM kb.documents`) != before {
		t.Fatal("the refused create left a document")
	}

	theirs := f.doc(f.other, "Theirs", "t")
	_, err = f.svc.EditForAI(ctx, me, theirs.ID, Edit{BaseVersion: 1, Title: "Theirs", Markdown: "mine now"}, "")
	isErr(t, err, ErrNotFound, "edit another user's private document")
	f.publish(theirs.ID)
	_, err = f.svc.TrashForAI(ctx, me, theirs.ID, "")
	isErr(t, err, ErrForbidden, "trash another user's public document")

	_, err = f.svc.CreateForAI(ctx, me, NewDocument{Title: "Keys", Markdown: "password: hunter2hunter2", Kind: "note", Lang: "vi"}, "")
	isErr(t, err, ErrSecret, "a note holding a secret")

	// Trash and restore through AI, and the version AI writes is AI-made.
	if _, err := f.svc.TrashForAI(ctx, me, plain.ID, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.RestoreForAI(ctx, me, plain.ID, ""); err != nil {
		t.Fatal(err)
	}
	out, err := f.svc.EditForAI(ctx, me, plain.ID, Edit{BaseVersion: 1, Title: "Plain", Markdown: "p2"}, "")
	if err != nil || out.Version != 2 {
		t.Fatalf("edit %+v %v", out, err)
	}
	if f.count(`SELECT count(*) FROM kb.versions WHERE document_id = $1 AND version = 2 AND ai_made AND via = 'api'`, plain.ID) != 1 {
		t.Fatal("the AI edit is not marked AI-made")
	}
}

func (f *fixture) reloadDoc(id string) Document {
	f.t.Helper()
	d, err := f.svc.GetDocument(context.Background(), Viewer{f.owner}, id)
	if err != nil {
		f.t.Fatal(err)
	}
	return d.Document
}

// A shared document (public, or with a live share link) is never edited by
// AI, and nothing is written when it is refused.
func TestAIEditRefusesSharedDocuments(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	public := f.doc(f.owner, "Public", "p")
	f.publish(public.ID)
	linked := f.doc(f.owner, "Linked", "l")
	f.exec(`INSERT INTO kb.share_links (id, document_id, token_hash, created_by) VALUES ($1, $2, $3, $4)`,
		newUUID(), linked.ID, strings.Repeat("a", 64), f.owner)
	for _, d := range []Document{public, linked} {
		_, err := f.svc.EditForAI(ctx, me, d.ID, Edit{BaseVersion: 1, Title: d.Title, Markdown: "changed by AI"}, "")
		isErr(t, err, ErrShared, "edit of "+d.Title)
		if f.count(`SELECT count(*) FROM kb.versions WHERE document_id = $1`, d.ID) != 1 {
			t.Fatalf("%s: the refused edit wrote a version", d.Title)
		}
	}
	// The owner still edits it in the app.
	if _, err := f.svc.EditDocument(ctx, me, public.ID, Edit{BaseVersion: 1, Title: "Public", Markdown: "by hand"}, ""); err != nil {
		t.Fatal(err)
	}
	// An expired link no longer shares the document.
	f.exec(`UPDATE kb.share_links SET expires_at = $2 WHERE document_id = $1`, linked.ID, f.clock.Add(-time.Hour))
	if _, err := f.svc.EditForAI(ctx, me, linked.ID, Edit{BaseVersion: 1, Title: "Linked", Markdown: "now private"}, ""); err != nil {
		t.Fatalf("edit after the link expired: %v", err)
	}
}

// The switch refuses AI writes before chat, with ErrClosed, and leaves
// nothing behind.
func TestAIWritesRefusedWhileReadOnly(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.to(StateLegacy, StateFrozen, StateChatRead)
	me := Viewer{f.owner}
	_, err := f.svc.CreateForAI(ctx, me, NewDocument{Title: "N", Markdown: "n", Kind: "note", Lang: "vi"}, "op-1")
	isErr(t, err, ErrClosed, "create in chat-read")
	_, err = f.svc.Remember(ctx, me, RememberFact{Topic: "Máy", Fact: "Dùng Mac mini."}, "")
	isErr(t, err, ErrClosed, "remember in chat-read")
	if st, err := f.svc.Status(ctx); err != nil || !st.Readable || st.Writable {
		t.Fatalf("status %+v %v", st, err)
	}
	if f.count(`SELECT count(*) FROM kb.documents`)+f.count(`SELECT count(*) FROM kb.operations`) != 0 {
		t.Fatal("a refused write left rows")
	}
}

func TestAIWriteRetryWithOpIDWritesOnce(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	in := NewDocument{Title: "Once", Markdown: "once", Kind: "note", Lang: "vi"}
	first, err := f.svc.CreateForAI(ctx, me, in, "tunelo:op-7")
	if err != nil {
		t.Fatal(err)
	}
	again, err := f.svc.CreateForAI(ctx, me, in, "tunelo:op-7")
	if err != nil || again.ID != first.ID {
		t.Fatalf("retry %+v %v, want %s", again, err, first.ID)
	}
	if n := f.count(`SELECT count(*) FROM kb.documents WHERE title = 'Once'`); n != 1 {
		t.Fatalf("%d documents after a retry", n)
	}
	in.Title = "Other"
	_, err = f.svc.CreateForAI(ctx, me, in, "tunelo:op-7")
	isErr(t, err, ErrOpReused, "the same op id for another request")

	fact := RememberFact{Topic: "Máy", Fact: "Dùng Mac mini."}
	r1, err := f.svc.Remember(ctx, me, fact, "tunelo:op-8")
	if err != nil {
		t.Fatal(err)
	}
	r2, err := f.svc.Remember(ctx, me, fact, "tunelo:op-8")
	if err != nil || r1.UndoToken == "" || r2.UndoToken != "" || r2.DocumentID != r1.DocumentID || r2.Action != r1.Action ||
		!r2.UndoExpiresAt.Equal(r1.UndoExpiresAt) {
		t.Fatalf("remember retry %+v %v, want %+v without its undo token", r2, err, r1)
	}
	// The undo token is kept only as its hash.
	if n := f.count(`SELECT count(*) FROM kb.operations WHERE position($1 in result::text) > 0`, r1.UndoToken); n != 0 {
		t.Fatal("the undo token is stored in the clear")
	}
	if f.count(`SELECT count(*) FROM kb.memory_undos`) != 1 || strings.Count(f.markdownOf(r1.DocumentID), "Mac mini") != 1 {
		t.Fatal("a retried remember wrote twice")
	}
}

func TestRememberAndUndo(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	first, err := f.svc.Remember(ctx, me, RememberFact{Topic: "Máy tính", Fact: "Dùng  Mac mini\nở nhà."}, "")
	if err != nil {
		t.Fatal(err)
	}
	if first.Action != "created" || first.Topic != "Máy tính" || first.UndoToken == "" || !first.UndoExpiresAt.Equal(f.clock.Add(MemoryUndoTTL)) {
		t.Fatalf("first %+v", first)
	}
	// 2026-12-01 03:00 UTC is 10:00 in Vietnam.
	if got := f.markdownOf(first.DocumentID); got != "- 2026-12-01: Dùng Mac mini ở nhà." {
		t.Fatalf("topic text %q", got)
	}
	// The same topic, folded, appends; a chat's topic is apart.
	second, err := f.svc.Remember(ctx, me, RememberFact{Topic: "may TINH", Fact: "Có PC Windows."}, "")
	if err != nil || second.Action != "appended" || second.DocumentID != first.DocumentID {
		t.Fatalf("second %+v %v", second, err)
	}
	f.joinChat(45, f.owner)
	inChat, err := f.svc.Remember(ctx, me, RememberFact{Topic: "Máy tính", Fact: "Nhóm dùng Linux.", ChatID: 45}, "")
	if err != nil || inChat.Action != "created" || inChat.DocumentID == first.DocumentID {
		t.Fatalf("chat topic %+v %v", inChat, err)
	}
	general, err := f.svc.MemoryForAI(ctx, me, AIPathMCP, 0)
	if err != nil || len(general.Topics) != 1 || general.Topics[0].Items != 2 {
		t.Fatalf("general index %+v %v", general.Topics, err)
	}
	withChat, err := f.svc.MemoryForAI(ctx, me, AIPathMCP, 45)
	if err != nil || len(withChat.Topics) != 2 {
		t.Fatalf("index with the chat %+v %v", withChat.Topics, err)
	}

	res, err := f.svc.UndoMemory(ctx, me, second.UndoToken, "")
	if err != nil || res.Trashed {
		t.Fatalf("undo the append %+v %v", res, err)
	}
	if got := f.markdownOf(first.DocumentID); strings.Contains(got, "PC Windows") || !strings.Contains(got, "Mac mini") {
		t.Fatalf("after undo %q", got)
	}
	res, err = f.svc.UndoMemory(ctx, me, inChat.UndoToken, "")
	if err != nil || !res.Trashed {
		t.Fatalf("undo the new topic %+v %v", res, err)
	}
	_, err = f.svc.UndoMemory(ctx, Viewer{f.other}, first.UndoToken, "")
	isErr(t, err, ErrNotFound, "someone else's undo token")
}

func TestRememberRefusals(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	cases := []struct {
		fact RememberFact
		want error
	}{
		{RememberFact{Topic: "Khoá", Fact: "ghp_" + strings.Repeat("a", 36)}, ErrSecret},
		{RememberFact{Topic: "Giấy tờ", Fact: "Số CCCD là 079123456789"}, ErrNeverKept},
		{RememberFact{Topic: "Thẻ", Fact: "4111 1111 1111 1111"}, ErrNeverKept},
		{RememberFact{Topic: "Sức khoẻ", Fact: "Bị dị ứng.", Sensitive: true}, ErrSensitiveOff},
		{RememberFact{Topic: "", Fact: "x"}, ErrInvalid},
	}
	for _, c := range cases {
		_, err := f.svc.Remember(ctx, me, c.fact, "")
		isErr(t, err, c.want, c.fact.Topic)
	}
	// A date is not a number memory refuses.
	if _, err := f.svc.Remember(ctx, me, RememberFact{Topic: "Lịch", Fact: "Họp ngày 2027-05-01."}, ""); err != nil {
		t.Fatal(err)
	}
	// A shared topic is not written.
	shared := f.topic(f.owner, "Chung", "- 2026-11-01: x")
	f.publish(shared.ID)
	_, err := f.svc.Remember(ctx, me, RememberFact{Topic: "Chung", Fact: "y"}, "")
	isErr(t, err, ErrShared, "a shared topic")

	on := true
	if _, err := f.svc.SetMemorySettings(ctx, me, MemorySettingsChange{Paused: &on}, ""); err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.Remember(ctx, me, RememberFact{Topic: "Lịch", Fact: "x"}, "")
	isErr(t, err, ErrMemoryPaused, "a paused memory")
}

func TestSecretKinds(t *testing.T) {
	// The key header is built here so no literal one sits in the source.
	pemHeader := "-----BEGIN " + "OPENSSH PRIVATE KEY-----"
	cases := map[string]bool{
		"password = process.env.DB_PASSWORD": false,
		"DB_PASSWORD=s3cr3tValue!":           true,
		"api_key: <your key>":                false,
		pemHeader:                            true,
		"sk-ant-" + strings.Repeat("x", 40):  true,
		"Mật khẩu nằm trong trình quản lý":   false,
	}
	for text, want := range cases {
		if got := len(SecretKinds(text)) > 0; got != want {
			t.Errorf("%q: secret %t, want %t", text, got, want)
		}
	}
	if !errors.Is(&SecretError{Kinds: []string{"x"}}, ErrSecret) {
		t.Fatal("SecretError is not ErrSecret")
	}
}

// joinChat makes chat id (once) and adds user to it.
func (f *fixture) joinChat(id, user int64) {
	f.t.Helper()
	f.exec(`INSERT INTO chats (id, tenant_id, type, creator_id) VALUES ($1, $2, 'group', $3) ON CONFLICT DO NOTHING`, id, tenant, user)
	f.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2)`, id, user)
}

// AI changes of a shared document are refused like edits, in the change's
// transaction: trashing (which would stop its links), retagging, moving,
// and restoring a public one (which would publish it again).
func TestAIChangesRefuseSharedDocuments(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	coll, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "Nơi khác"}, "")
	if err != nil {
		t.Fatal(err)
	}
	public := f.doc(f.owner, "Public", "p")
	f.publish(public.ID)
	linked := f.doc(f.owner, "Linked", "l")
	f.exec(`INSERT INTO kb.share_links (id, document_id, token_hash, created_by) VALUES ($1, $2, $3, $4)`,
		newUUID(), linked.ID, strings.Repeat("b", 64), f.owner)
	for _, d := range []Document{public, linked} {
		_, err := f.svc.TrashForAI(ctx, me, d.ID, "")
		isErr(t, err, ErrShared, "trash of "+d.Title)
		_, err = f.svc.SetTagsForAI(ctx, me, d.ID, []string{"ai"}, "")
		isErr(t, err, ErrShared, "tags of "+d.Title)
		_, err = f.svc.MoveForAI(ctx, me, d.ID, Placement{CollectionID: coll.ID}, "")
		isErr(t, err, ErrShared, "move of "+d.Title)
		after := f.reloadDoc(d.ID)
		if after.CollectionID != "" || len(after.Tags) != 0 {
			t.Fatalf("%s changed: %+v", d.Title, after)
		}
	}
	if f.count(`SELECT count(*) FROM kb.share_links WHERE document_id = $1 AND revoked_at IS NULL`, linked.ID) != 1 {
		t.Fatal("a refused trash stopped the share link")
	}
	if f.count(`SELECT count(*) FROM kb.documents WHERE deleted_at IS NOT NULL`) != 0 {
		t.Fatal("a refused trash trashed")
	}
	// A public document the owner trashed stays there for AI.
	if _, err := f.svc.TrashDocument(ctx, me, public.ID, ""); err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.RestoreForAI(ctx, me, public.ID, "")
	isErr(t, err, ErrShared, "restore of a public document")
	// A private one is still changed.
	plain := f.doc(f.owner, "Plain", "x")
	if _, err := f.svc.SetTagsForAI(ctx, me, plain.ID, []string{"ai"}, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.TrashForAI(ctx, me, plain.ID, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.RestoreForAI(ctx, me, plain.ID, ""); err != nil {
		t.Fatal(err)
	}
}

// AI writes the memory only through Remember: no note saved, moved or
// copied from a message into the memory collection, and no memory topic
// edited, retagged or moved out by the generic writes.
func TestAIWritesMemoryOnlyByRemembering(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	topic := f.topic(f.owner, "Máy", "- 2026-11-01: Dùng Mac mini.")
	memory := f.memoryCollection(f.owner)
	plain := f.doc(f.owner, "Plain", "x")

	_, err := f.svc.CreateForAI(ctx, me, NewDocument{Title: "Giấy tờ", Markdown: "Số CCCD là 079123456789", Kind: "note", Lang: "vi", CollectionID: memory}, "")
	isErr(t, err, ErrMemoryRememberOnly, "a note into the memory")
	_, err = f.svc.EditForAI(ctx, me, topic.ID, Edit{BaseVersion: 1, Title: "Máy", Markdown: "- 2026-11-01: Dùng Mac mini.\n- stk 0123456789"}, "")
	isErr(t, err, ErrMemoryRememberOnly, "an edit of a topic")
	_, err = f.svc.SetTagsForAI(ctx, me, topic.ID, nil, "")
	isErr(t, err, ErrMemoryRememberOnly, "tags of a topic")
	_, err = f.svc.MoveForAI(ctx, me, topic.ID, Placement{}, "")
	isErr(t, err, ErrMemoryRememberOnly, "a topic moved out")
	_, err = f.svc.MoveForAI(ctx, me, plain.ID, Placement{CollectionID: memory}, "")
	isErr(t, err, ErrMemoryRememberOnly, "a note moved in")
	if n := f.count(`SELECT count(*) FROM kb.documents WHERE collection_id = $1`, memory); n != 1 {
		t.Fatalf("%d documents in the memory", n)
	}
	if got := f.markdownOf(topic.ID); got != "- 2026-11-01: Dùng Mac mini." {
		t.Fatalf("topic text %q", got)
	}
	// Remember still writes it.
	if _, err := f.svc.Remember(ctx, me, RememberFact{Topic: "máy", Fact: "Có PC Windows."}, ""); err != nil {
		t.Fatal(err)
	}
}

// A memory topic of a chat hidden from AI is out of every AI read, and
// Remember neither writes it nor makes one for that chat.
func TestMemoryTopicsOfHiddenChatsLeaveAI(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	f.joinChat(71, f.owner)
	f.joinChat(72, f.owner)
	shown := f.topic(f.owner, "Nhóm A", "- 2026-11-01: zebra shown", "chat:71")
	hidden := f.topic(f.owner, "Nhóm B", "- 2026-11-01: zebra hidden", "chat:72")
	if err := f.chatChoice(f.owner, 72, true); err != nil {
		t.Fatal(err)
	}
	docs, err := f.svc.ForAI(ctx, me, AIPathMCP, []string{shown.ID, hidden.ID})
	if err != nil || len(docs) != 1 || docs[0].ID != shown.ID {
		t.Fatalf("ForAI %+v %v", docs, err)
	}
	page, err := f.svc.SearchForAI(ctx, me, AIPathMCP, SearchRequest{Query: "zebra", Scope: SearchAll})
	if err != nil || len(page.Hits) != 1 || page.Hits[0].Document.ID != shown.ID {
		t.Fatalf("search %+v %v", page.Hits, err)
	}
	list, err := f.svc.ListForAI(ctx, me, AIPathMCP, AIListFilter{})
	if err != nil || !slices.Equal(docIDs(list.Documents), []string{shown.ID}) {
		t.Fatalf("list %v %v", docIDs(list.Documents), err)
	}
	m, err := f.svc.MemoryForAI(ctx, me, AIPathMCP, 72)
	if err != nil || len(m.Topics) != 0 {
		t.Fatalf("memory index of the hidden chat %+v %v", m.Topics, err)
	}
	_, err = f.svc.Remember(ctx, me, RememberFact{Topic: "Nhóm B", Fact: "x", ChatID: 72}, "")
	isErr(t, err, ErrTopicUnavailable, "remember in a hidden chat")
	if got := f.markdownOf(hidden.ID); got != "- 2026-11-01: zebra hidden" {
		t.Fatalf("hidden topic text %q", got)
	}
	if n := f.count(`SELECT count(*) FROM kb.documents`); n != 2 {
		t.Fatalf("%d documents, want the two topics only", n)
	}
	// A chat the owner never joined counts as hidden too.
	_, err = f.svc.Remember(ctx, me, RememberFact{Topic: "Lạ", Fact: "x", ChatID: 999}, "")
	isErr(t, err, ErrTopicUnavailable, "remember in an unknown chat")
}

// Remember matches only topics AI may read: a hidden topic of the same name
// is as if missing (a new one is made beside it), and a memory collection
// hidden from AI gets no new topic.
func TestRememberSkipsTopicsAIMayNotRead(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	hidden := f.topic(f.owner, "Máy", "- 2026-11-01: Dùng Mac mini.")
	if _, err := f.svc.SetDocumentHiddenFromAI(ctx, me, hidden.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	got, err := f.svc.Remember(ctx, me, RememberFact{Topic: "Máy", Fact: "Có PC Windows."}, "")
	if err != nil || got.Action != "created" || got.DocumentID == hidden.ID {
		t.Fatalf("remember beside a hidden topic %+v %v", got, err)
	}
	if text := f.markdownOf(hidden.ID); text != "- 2026-11-01: Dùng Mac mini." {
		t.Fatalf("hidden topic text %q", text)
	}

	if _, err := f.svc.SetCollectionHiddenFromAI(ctx, me, f.memoryCollection(f.owner), true, ""); err != nil {
		t.Fatal(err)
	}
	before := f.count(`SELECT count(*) FROM kb.documents`)
	_, err = f.svc.Remember(ctx, me, RememberFact{Topic: "Mới", Fact: "x"}, "")
	isErr(t, err, ErrTopicUnavailable, "a topic in a hidden memory collection")
	if f.count(`SELECT count(*) FROM kb.documents`) != before {
		t.Fatal("a topic was made in a memory collection hidden from AI")
	}
}

// A sensitive fact appended to a topic marks the topic sensitive, so it is
// withheld once sensitive topics are turned off.
func TestRememberSensitiveAppendMarksTheTopic(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	on, off := true, false
	if _, err := f.svc.SetMemorySettings(ctx, me, MemorySettingsChange{Sensitive: &on}, ""); err != nil {
		t.Fatal(err)
	}
	first, err := f.svc.Remember(ctx, me, RememberFact{Topic: "Sức khoẻ", Fact: "Ngủ sớm."}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.Remember(ctx, me, RememberFact{Topic: "Sức khoẻ", Fact: "Bị dị ứng tôm.", Sensitive: true}, ""); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(f.reloadDoc(first.DocumentID).Tags, sensitiveTag) {
		t.Fatal("the topic is not marked sensitive")
	}
	// Once more: the tag is not added twice.
	if _, err := f.svc.Remember(ctx, me, RememberFact{Topic: "Sức khoẻ", Fact: "Uống thuốc.", Sensitive: true}, ""); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM kb.tags WHERE document_id = $1`, first.DocumentID); n != 1 {
		t.Fatalf("%d tags", n)
	}
	if _, err := f.svc.SetMemorySettings(ctx, me, MemorySettingsChange{Sensitive: &off}, ""); err != nil {
		t.Fatal(err)
	}
	page, err := f.svc.SearchForAI(ctx, me, AIPathMCP, SearchRequest{Query: "tôm", Scope: SearchAll})
	if err != nil || len(page.Hits) != 0 {
		t.Fatalf("a sensitive topic reached AI: %+v %v", page.Hits, err)
	}
}

// An AI edit is checked for secrets in what it adds only: a note that
// already holds a secret-looking line can still be appended to, and a new
// secret is refused.
func TestAIEditChecksOnlyAddedTextForSecrets(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	old := "DB_PASSWORD=s3cr3tValue!"
	d := f.doc(f.owner, "Cấu hình", old)
	out, err := f.svc.EditForAI(ctx, me, d.ID, Edit{BaseVersion: 1, Title: "Cấu hình", Markdown: old + "\n\nDùng cổng mặc định."}, "")
	if err != nil || out.Version != 2 {
		t.Fatalf("append to a note with an old secret line: %+v %v", out, err)
	}
	_, err = f.svc.EditForAI(ctx, me, d.ID, Edit{BaseVersion: 2, Title: "Cấu hình", Markdown: old + "\n\nDùng cổng mặc định.\nAPI_KEY=abcd1234XYZ!"}, "")
	isErr(t, err, ErrSecret, "a new secret line")
	_, err = f.svc.EditForAI(ctx, me, d.ID, Edit{BaseVersion: 2, Title: "sk-ant-" + strings.Repeat("x", 40), Markdown: old + "\n\nDùng cổng mặc định."}, "")
	isErr(t, err, ErrSecret, "a secret title")
	if got := AddedText("a\nb\nb", "b\na\nc\nb\nb"); got != "c\nb" {
		t.Fatalf("AddedText %q", got)
	}
}

// A confirmed AI write retried under its op id is answered from the first
// write, also through the lookups the MCP tools ask before a confirm token.
func TestAIWriteLookupsAnswerARetry(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	in := NewDocument{Title: "Một lần", Markdown: "x", Kind: "note", Lang: "vi"}
	if _, done, err := f.svc.CreatedForAI(ctx, me, AIPathMCP, in, "op-c"); err != nil || done {
		t.Fatalf("before the write: done %t %v", done, err)
	}
	made, err := f.svc.CreateForAI(ctx, me, in, "op-c")
	if err != nil {
		t.Fatal(err)
	}
	got, done, err := f.svc.CreatedForAI(ctx, me, AIPathMCP, in, "op-c")
	if err != nil || !done || got.ID != made.ID {
		t.Fatalf("created %+v %t %v", got, done, err)
	}
	other := in
	other.Title = "Khác"
	_, _, err = f.svc.CreatedForAI(ctx, me, AIPathMCP, other, "op-c")
	isErr(t, err, ErrOpReused, "another request under the op id")

	edited, err := f.svc.EditForAI(ctx, me, made.ID, Edit{BaseVersion: 1, Title: "Một lần", Markdown: "x\ny"}, "op-e")
	if err != nil {
		t.Fatal(err)
	}
	got, done, err = f.svc.EditedForAI(ctx, me, AIPathMCP, made.ID, "op-e")
	if err != nil || !done || got.Version != edited.Version {
		t.Fatalf("edited %+v %t %v", got, done, err)
	}
	_, _, err = f.svc.EditedForAI(ctx, me, AIPathMCP, made.ID, "op-c")
	isErr(t, err, ErrOpReused, "a create's op id for an edit")
	// Once hidden from AI, the first answer is not given again.
	if _, err := f.svc.SetDocumentHiddenFromAI(ctx, me, made.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	if _, done, err := f.svc.EditedForAI(ctx, me, AIPathMCP, made.ID, "op-e"); err != nil || done {
		t.Fatalf("hidden: done %t %v", done, err)
	}
}
