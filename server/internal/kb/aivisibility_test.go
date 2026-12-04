package kb

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

// chatChoice runs RecordChatAIChoice as the chat runs it: in the
// transaction that changes the membership.
func (f *fixture) chatChoice(user, chatID int64, hidden bool) error {
	return pgx.BeginFunc(context.Background(), f.st.Pool(), func(tx pgx.Tx) error {
		if _, err := tx.Exec(context.Background(), `UPDATE chat_members SET hidden_from_ai = $3 WHERE chat_id = $1 AND user_id = $2`,
			chatID, user, hidden); err != nil {
			return err
		}
		return f.svc.RecordChatAIChoice(context.Background(), tx, user, chatID, hidden)
	})
}

// deleteChat deletes every membership of chatID as the chat's deleteChat
// does, keeping the choices first.
func (f *fixture) deleteChat(chatID int64) {
	f.t.Helper()
	err := pgx.BeginFunc(context.Background(), f.st.Pool(), func(tx pgx.Tx) error {
		if err := f.svc.KeepChatAIChoices(context.Background(), tx, chatID); err != nil {
			return err
		}
		_, err := tx.Exec(context.Background(), `DELETE FROM chat_members WHERE chat_id = $1`, chatID)
		return err
	})
	if err != nil {
		f.t.Fatal(err)
	}
}

// savedFromChat saves a message holding marker from a new chat of the
// owner and returns the document and the chat.
func (e *fileEnv) savedFromChat(marker string) (Document, int64) {
	e.t.Helper()
	c := e.chat(e.owner)
	e.message(c, 1, e.owner, "Tin nhắn "+marker)
	saved, err := e.svc.SaveFromMessage(context.Background(), Viewer{e.owner}, SaveMessage{ChatID: c, Seq: 1}, "")
	if err != nil {
		e.t.Fatal(err)
	}
	return saved.Document, c
}

// reachesAI reports whether anything of the document with marker reaches
// AI on path: through ForAI by id, or through SearchForAI by its marker.
func (f *fixture) reachesAI(path AIPath, id, marker string) bool {
	f.t.Helper()
	ctx := context.Background()
	me := Viewer{f.owner}
	docs, err := f.svc.ForAI(ctx, me, path, []string{id})
	if err != nil {
		f.t.Fatalf("%s: ForAI: %v", path, err)
	}
	page, err := f.svc.SearchForAI(ctx, me, path, SearchRequest{Query: marker, Scope: SearchAll})
	if err != nil {
		f.t.Fatalf("%s: SearchForAI: %v", path, err)
	}
	sent := false
	if err := f.svc.SendToAI(ctx, me, path, []string{id}, func(d []AIDocument) error {
		b, _ := json.Marshal(d)
		sent = strings.Contains(string(b), marker)
		return nil
	}); err != nil {
		f.t.Fatalf("%s: SendToAI: %v", path, err)
	}
	// Search by meaning: the documents of the first question, the passages
	// of the second and the hits read again for the web.
	candidates, err := f.svc.CandidatesForAI(ctx, me, path, SearchAll)
	if err != nil {
		f.t.Fatalf("%s: CandidatesForAI: %v", path, err)
	}
	passages, err := f.svc.PassagesForAI(ctx, me, path, SearchAll, []string{id})
	if err != nil {
		f.t.Fatalf("%s: PassagesForAI: %v", path, err)
	}
	hits, err := f.svc.MeaningHitsForAI(ctx, me, path, SearchAll, []MeaningRef{{DocumentID: id, Relevance: 1}})
	if err != nil {
		f.t.Fatalf("%s: MeaningHitsForAI: %v", path, err)
	}
	b, _ := json.Marshal(struct {
		Docs       []AIDocument
		Page       SearchPage
		Candidates []MeaningCandidate
		Passages   []MeaningPassage
		Hits       []SearchHit
	}{docs, page, candidates, passages, hits})
	return strings.Contains(string(b), marker) || sent
}

// Every way of hiding keeps a document from every path to AI: its id reads
// nothing, a search finds nothing, and the marker in its title and text is
// in nothing returned. Missing data reads as hidden. The owner still finds
// it by search.
func TestHiddenFromAIOnEveryPath(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	type ruleCase struct {
		name   string
		hidden bool
		make   func(marker string) string
	}
	note := func(marker string) Document { return e.doc(e.owner, "Bài "+marker, "Nội dung "+marker) }
	cases := []ruleCase{
		{"shown", false, func(m string) string { return note(m).ID }},
		{"document hidden", true, func(m string) string {
			d := note(m)
			if _, err := e.svc.SetDocumentHiddenFromAI(ctx, me, d.ID, true, ""); err != nil {
				t.Fatal(err)
			}
			return d.ID
		}},
		{"collection hidden", true, func(m string) string {
			c := e.hiddenCollection(e.owner, "Ẩn "+m)
			d := note(m)
			if _, err := e.svc.MoveDocument(ctx, me, d.ID, Placement{CollectionID: c.ID}, ""); err != nil {
				t.Fatal(err)
			}
			return d.ID
		}},
		{"collection above hidden", true, func(m string) string {
			top, err := e.svc.CreateCollection(ctx, me, NewCollection{Name: "Trên " + m}, "")
			if err != nil {
				t.Fatal(err)
			}
			mid, err := e.svc.CreateCollection(ctx, me, NewCollection{Name: "Giữa", ParentID: top.ID}, "")
			if err != nil {
				t.Fatal(err)
			}
			low, err := e.svc.CreateCollection(ctx, me, NewCollection{Name: "Dưới", ParentID: mid.ID}, "")
			if err != nil {
				t.Fatal(err)
			}
			d := note(m)
			if _, err := e.svc.MoveDocument(ctx, me, d.ID, Placement{CollectionID: low.ID}, ""); err != nil {
				t.Fatal(err)
			}
			if _, err := e.svc.SetCollectionHiddenFromAI(ctx, me, top.ID, true, ""); err != nil {
				t.Fatal(err)
			}
			return d.ID
		}},
		{"collections in a loop", true, func(m string) string {
			a, err := e.svc.CreateCollection(ctx, me, NewCollection{Name: "A " + m}, "")
			if err != nil {
				t.Fatal(err)
			}
			b, err := e.svc.CreateCollection(ctx, me, NewCollection{Name: "B", ParentID: a.ID}, "")
			if err != nil {
				t.Fatal(err)
			}
			d := note(m)
			if _, err := e.svc.MoveDocument(ctx, me, d.ID, Placement{CollectionID: b.ID}, ""); err != nil {
				t.Fatal(err)
			}
			e.exec(`UPDATE kb.collections SET parent_id = $2 WHERE id = $1`, a.ID, b.ID)
			return d.ID
		}},
		{"source chat hidden", true, func(m string) string {
			d, c := e.savedFromChat(m)
			if err := e.chatChoice(e.owner, c, true); err != nil {
				t.Fatal(err)
			}
			return d.ID
		}},
		{"source chat membership gone, no copy", true, func(m string) string {
			d, c := e.savedFromChat(m)
			e.exec(`DELETE FROM chat_members WHERE chat_id = $1`, c)
			return d.ID
		}},
		{"copy says hidden, restored membership says shown", true, func(m string) string {
			d, c := e.savedFromChat(m)
			e.exec(`INSERT INTO kb.chat_ai_snapshots (tenant_id, user_id, chat_id, hidden_from_ai) VALUES ($1, $2, $3, true)`, tenant, e.owner, c)
			return d.ID
		}},
		{"source chat deleted while hidden", true, func(m string) string {
			d, c := e.savedFromChat(m)
			if err := e.chatChoice(e.owner, c, true); err != nil {
				t.Fatal(err)
			}
			e.deleteChat(c)
			return d.ID
		}},
		{"source chat deleted while shown", false, func(m string) string {
			d, c := e.savedFromChat(m)
			if err := e.chatChoice(e.owner, c, true); err != nil {
				t.Fatal(err)
			}
			if err := e.chatChoice(e.owner, c, false); err != nil {
				t.Fatal(err)
			}
			e.deleteChat(c)
			return d.ID
		}},
		{"left the source chat while hidden", true, func(m string) string {
			d, c := e.savedFromChat(m)
			if err := e.chatChoice(e.owner, c, true); err != nil {
				t.Fatal(err)
			}
			e.exec(`UPDATE chat_members SET left_at = now() WHERE chat_id = $1 AND user_id = $2`, c, e.owner)
			return d.ID
		}},
		{"in the trash", true, func(m string) string {
			d := note(m)
			if _, err := e.svc.TrashDocument(ctx, me, d.ID, ""); err != nil {
				t.Fatal(err)
			}
			return d.ID
		}},
		{"another user's private", true, func(m string) string {
			return e.doc(e.other, "Bài "+m, "Nội dung "+m).ID
		}},
	}
	for i, c := range cases {
		marker := "zmark" + string(rune('a'+i)) + "q"
		id := c.make(marker)
		for _, path := range AIPaths {
			if got := e.reachesAI(path, id, marker); got == c.hidden {
				t.Errorf("%s on %s: reaches AI %t", c.name, path, got)
			}
		}
		// Hidden from AI is not hidden from its owner.
		if c.hidden && c.name != "in the trash" && c.name != "another user's private" {
			if got := e.searchIDs(me, marker, SearchAll); len(got) != 1 || got[0] != id {
				t.Errorf("%s: the owner's search found %v", c.name, got)
			}
		}
	}
	if _, err := e.svc.ForAI(ctx, me, "elsewhere", nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unknown path: %v", err)
	}
}

// What was read for AI before a hide is not what is sent: the check runs
// again right before each send, and a document hidden, shown and hidden
// again in between does not go.
func TestHideBetweenPrepareAndSend(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	d := f.doc(f.owner, "Kế hoạch", "zbetween nội dung")
	for _, hidden := range []bool{true, false} {
		if _, err := f.svc.SetDocumentHiddenFromAI(ctx, me, d.ID, hidden, ""); err != nil {
			t.Fatal(err)
		}
	}
	prepared, err := f.svc.ForAI(ctx, me, AIPathSemanticSearch, []string{d.ID})
	if err != nil || len(prepared) != 1 {
		t.Fatalf("prepared %v %v", prepared, err)
	}
	if _, err := f.svc.SetDocumentHiddenFromAI(ctx, me, d.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	called := false
	if err := f.svc.SendToAI(ctx, me, AIPathSemanticSearch, []string{prepared[0].ID}, func([]AIDocument) error {
		called = true
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if called {
		t.Fatal("a document hidden after it was prepared was sent")
	}
	// Under the hold AI reads nothing.
	if _, err := f.svc.SetDocumentHiddenFromAI(ctx, me, d.ID, false, ""); err != nil {
		t.Fatal(err)
	}
	f.hold(true)
	if _, err := f.svc.ForAI(ctx, me, AIPathMCP, []string{d.ID}); !errors.Is(err, ErrClosed) {
		t.Fatalf("under the hold: %v", err)
	}
}

// Hiding is logged before it is reported; showing again is not. A replay
// on an older copy hides again.
func TestHidingIsLoggedAndReplayed(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	d := e.doc(e.owner, "A", "x")
	coll, err := e.svc.CreateCollection(ctx, me, NewCollection{Name: "C"}, "")
	if err != nil {
		t.Fatal(err)
	}
	saved, c := e.savedFromChat("zlogged")
	before := len(e.events())
	if _, err := e.svc.SetDocumentHiddenFromAI(ctx, me, d.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.SetCollectionHiddenFromAI(ctx, me, coll.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	if err := e.chatChoice(e.owner, c, true); err != nil {
		t.Fatal(err)
	}
	// Hiding a chat nothing was saved from logs nothing.
	other := e.chat(e.owner)
	if err := e.chatChoice(e.owner, other, true); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.SetDocumentHiddenFromAI(ctx, me, d.ID, false, ""); err != nil {
		t.Fatal(err)
	}
	evs := e.events()[before:]
	var kinds []string
	for _, ev := range evs {
		kinds = append(kinds, ev.Kind)
	}
	if strings.Join(kinds, ",") != "hide-document,hide-collection,hide-chat" {
		t.Fatalf("logged %v", kinds)
	}
	if evs[2].User != e.owner || evs[2].Chat != c {
		t.Fatalf("hide-chat event %+v", evs[2])
	}
	// An older copy where all three are shown: the replay hides them.
	e.exec(`UPDATE kb.documents SET hidden_from_ai = false`)
	e.exec(`UPDATE kb.collections SET hidden_from_ai = false`)
	e.exec(`DELETE FROM kb.chat_ai_snapshots`)
	e.exec(`UPDATE chat_members SET hidden_from_ai = false`)
	err = pgx.BeginFunc(ctx, e.st.Pool(), func(tx pgx.Tx) error {
		rep := ReplayReport{Applied: map[string]int{}}
		for _, ev := range evs {
			if err := applyEvent(ctx, tx, tenant, ev, true, true, &rep); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if n := e.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND hidden_from_ai`, d.ID); n != 1 {
		t.Fatal("the document is not hidden again")
	}
	if n := e.count(`SELECT count(*) FROM kb.collections WHERE id = $1 AND hidden_from_ai`, coll.ID); n != 1 {
		t.Fatal("the collection is not hidden again")
	}
	if e.reachesAI(AIPathMCP, saved.ID, "zlogged") {
		t.Fatal("the document of the hidden chat reaches AI after the replay")
	}
}

// A hide that cannot be logged does not happen: the chat's change fails.
func TestChatHideFailsWithoutLog(t *testing.T) {
	e := openFiles(t)
	_, c := e.savedFromChat("znolog")
	e.svc.log = nil
	if err := e.chatChoice(e.owner, c, true); !errors.Is(err, ErrClosed) {
		t.Fatalf("hide without a log: %v", err)
	}
	if n := e.count(`SELECT count(*) FROM chat_members WHERE chat_id = $1 AND hidden_from_ai`, c); n != 0 {
		t.Fatal("the hide committed without its log record")
	}
	// Showing needs no record.
	if err := e.chatChoice(e.owner, c, false); err != nil {
		t.Fatal(err)
	}
}
