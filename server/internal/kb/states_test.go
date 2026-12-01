package kb

import (
	"context"
	"errors"
	"fmt"
	"testing"
)

// Every write path of the service in every state of the switch: only chat
// without hold writes, and a refused write leaves nothing behind. Reads
// follow AllowsRead: the owner from chat-read on, others and guests only
// without hold.
func TestEveryStateEveryWrite(t *testing.T) {
	ctx := context.Background()
	type setup struct {
		name   string
		states []State
		hold   bool
	}
	setups := []setup{
		{"legacy", toChat[:1], false},
		{"frozen", toChat[:2], false},
		{"frozen hold", toChat[:2], true},
		{"chat-read", toChat[:3], false},
		{"chat-read hold", toChat[:3], true},
		{"chat", toChat, false},
		{"chat hold", toChat, true},
	}
	for _, su := range setups {
		t.Run(su.name, func(t *testing.T) {
			// The data is made in chat on one database, then the anchor and
			// file are set to the state under test.
			f := open(t)
			me := Viewer{f.owner}
			d := f.doc(f.owner, "Doc", "x")
			f.publish(d.ID)
			gone := f.doc(f.owner, "In trash", "x")
			if _, err := f.svc.TrashDocument(ctx, me, gone.ID, ""); err != nil {
				t.Fatal(err)
			}
			c, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "C"}, "")
			if err != nil {
				t.Fatal(err)
			}
			f.clock = f.clock.Add(40 * day)
			// A database that never saw a switch has no privacy log either.
			f.exec(`UPDATE kb_anchor SET switch_epoch = 0, switch_state = '', log_seq = 0, log_hash = ''`)
			f.exec(`UPDATE kb.log_mark SET log_seq = 0, log_hash = ''`)
			f.path = f.t.TempDir() + "/switch.json"
			f.logDir = f.t.TempDir() + "/log"
			f.svc = f.service()
			f.to(su.states...)
			if su.hold {
				f.hold(true)
			}
			sw, err := ReadSwitch(f.path)
			if err != nil {
				t.Fatal(err)
			}
			open := sw.AllowsWrite(OpContent)

			before := f.count(`SELECT (SELECT count(*) FROM kb.documents) + (SELECT count(*) FROM kb.versions) + (SELECT count(*) FROM kb.collections)
				+ (SELECT count(*) FROM kb.tags) + (SELECT count(*) FROM kb.pins) + (SELECT count(*) FROM kb.links) + (SELECT count(*) FROM kb.operations)`)
			writes := []struct {
				name string
				run  func() error
			}{
				{"create", func() error {
					_, err := f.svc.CreateDocument(ctx, me, NewDocument{Title: "New", Markdown: "[[Doc]]", Kind: "note", Lang: "vi"}, "op-create")
					return err
				}},
				{"edit", func() error {
					_, err := f.svc.EditDocument(ctx, me, d.ID, Edit{BaseVersion: 1, Title: "Doc", Markdown: "y"}, "")
					return err
				}},
				{"move", func() error {
					_, err := f.svc.MoveDocument(ctx, me, d.ID, Placement{CollectionID: c.ID}, "")
					return err
				}},
				{"scope", func() error {
					_, err := f.svc.SetScope(ctx, me, d.ID, ScopeLibrary, "")
					return err
				}},
				{"tags", func() error {
					_, err := f.svc.SetTags(ctx, me, d.ID, []string{"t"}, "")
					return err
				}},
				{"pin", func() error { return f.svc.SetPinned(ctx, Viewer{f.other}, d.ID, true, "") }},
				{"restore version", func() error {
					_, err := f.svc.RestoreVersion(ctx, me, d.ID, 1, 2, "")
					return err
				}},
				{"create collection", func() error {
					_, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "D"}, "")
					return err
				}},
				{"move collection", func() error {
					_, err := f.svc.MoveCollection(ctx, me, c.ID, Placement{SortOrder: 4}, "")
					return err
				}},
				{"restore from trash", func() error {
					_, err := f.svc.RestoreFromTrash(ctx, me, gone.ID, "")
					return err
				}},
				{"trash", func() error {
					_, err := f.svc.TrashDocument(ctx, me, d.ID, "")
					return err
				}},
				{"purge expired", func() error {
					_, err := f.svc.PurgeExpired(ctx)
					return err
				}},
				{"purge from trash", func() error { return f.svc.PurgeFromTrash(ctx, me, d.ID, "") }},
			}
			for _, w := range writes {
				err := w.run()
				if open && err != nil {
					t.Fatalf("%s: %v", w.name, err)
				}
				if !open && !errors.Is(err, ErrClosed) {
					t.Fatalf("%s: got %v, want closed", w.name, err)
				}
			}
			if !open {
				after := f.count(`SELECT (SELECT count(*) FROM kb.documents) + (SELECT count(*) FROM kb.versions) + (SELECT count(*) FROM kb.collections)
					+ (SELECT count(*) FROM kb.tags) + (SELECT count(*) FROM kb.pins) + (SELECT count(*) FROM kb.links) + (SELECT count(*) FROM kb.operations)`)
				if after != before {
					t.Fatalf("refused writes changed rows: %d to %d", before, after)
				}
				reads := map[string]error{}
				_, reads["owner"] = f.svc.GetDocument(ctx, me, d.ID)
				_, reads["other"] = f.svc.GetDocument(ctx, Viewer{f.other}, d.ID)
				_, reads["guest"] = f.svc.GetDocument(ctx, Guest, d.ID)
				for who, exposed := range map[string]bool{"owner": false, "other": true, "guest": true} {
					err := reads[who]
					if sw.AllowsRead(exposed) {
						if err != nil {
							t.Fatalf("%s read: %v", who, err)
						}
					} else if who == "other" && sw.AllowsRead(false) {
						// A user under hold reads only their own documents.
						isErr(t, err, ErrNotFound, fmt.Sprintf("%s read under hold", who))
					} else {
						isErr(t, err, ErrClosed, who+" read")
					}
				}
			}
		})
	}
}
