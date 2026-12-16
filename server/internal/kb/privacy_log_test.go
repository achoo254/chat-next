package kb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// hiddenCollection makes a collection of owner under its «AI ghi» that is
// hidden from AI.
func (f *fixture) hiddenCollection(owner int64, name string) Collection {
	f.t.Helper()
	c := f.subCollection(owner, name, "")
	f.exec(`UPDATE kb.collections SET hidden_from_ai = true WHERE id = $1`, c.ID)
	c.HiddenFromAI = true
	return c
}

// guestSees reports whether a guest reads the document now.
func (f *fixture) guestSees(svc *Service, id string) bool {
	f.t.Helper()
	_, err := svc.GetDocument(context.Background(), Guest, id)
	switch {
	case err == nil:
		return true
	case errors.Is(err, ErrNotFound), errors.Is(err, ErrClosed):
		return false
	}
	f.t.Fatalf("guest read: %v", err)
	return false
}

// Every frame follows the one before it, events and their commits come in
// pairs, both marks name the last event, and every body opens with the key
// and names its frame.
func TestPrivacyLogChain(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	a, b := f.doc(f.owner, "A", "x"), f.doc(f.owner, "B", "x")
	for _, id := range []string{a.ID, b.ID} {
		if _, err := f.svc.TrashDocument(ctx, me, id, ""); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.svc.PurgeFromTrash(ctx, me, b.ID, ""); err != nil {
		t.Fatal(err)
	}
	frames := f.frames()
	if len(frames) != 6 {
		t.Fatalf("%d frames, want 6", len(frames))
	}
	zero := make([]byte, sha256.Size)
	for i, fr := range frames {
		if fr.seq != int64(i+1) {
			t.Fatalf("frame %d has seq %d", i, fr.seq)
		}
		prev := zero
		if i > 0 {
			prev = frames[i-1].hash
		}
		if !bytes.Equal(fr.prev, prev) {
			t.Fatalf("frame %d does not chain", fr.seq)
		}
		want := frameEvent
		if i%2 == 1 {
			want = frameCommit
			if fr.base != frames[i-1].seq {
				t.Fatalf("commit frame %d confirms %d", fr.seq, fr.base)
			}
		}
		if fr.kind != want {
			t.Fatalf("frame %d kind %d", fr.seq, fr.kind)
		}
	}
	got := []string{}
	for _, ev := range f.events() {
		got = append(got, ev.Kind+":"+ev.Doc)
		if ev.At != testClock.Unix() {
			t.Fatalf("event time %d", ev.At)
		}
	}
	if want := []string{"trash:" + a.ID, "trash:" + b.ID, "purge:" + b.ID}; !slices.Equal(got, want) {
		t.Fatalf("events %v, want %v", got, want)
	}
	anchor, mark := f.marks()
	if anchor != 5 || mark != 5 {
		t.Fatalf("marks %d %d, want the last event 5", anchor, mark)
	}
	// Bodies are all the same size: neither kind nor id shows.
	if len(frames[0].body) != len(frames[4].body) {
		t.Fatalf("bodies of %d and %d bytes", len(frames[0].body), len(frames[4].body))
	}
	// A body moved into another frame does not open there.
	moved := frames[2]
	moved.body = frames[0].body
	if _, err := openEvent(ctx, moved, testKeys(t).home); !errors.Is(err, ErrLogDamaged) {
		t.Fatalf("a moved body opened: %v", err)
	}
	// The other key opens nothing.
	if _, err := openEvent(ctx, frames[0], otherKey(t).home); !errors.Is(err, ErrLogDamaged) {
		t.Fatalf("another key opened a frame: %v", err)
	}
	// A restarted process continues the same chain.
	f.svc = f.service()
	if _, err := f.svc.RestoreFromTrash(ctx, me, a.ID, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.TrashDocument(ctx, me, a.ID, ""); err != nil {
		t.Fatal(err)
	}
	if n := len(f.frames()); n != 8 {
		t.Fatalf("%d frames after restart, want 8", n)
	}
}

// A log that cannot be written fails the change, and the database keeps
// what it had.
func TestLogFailureFailsTheChange(t *testing.T) {
	ctx := context.Background()
	for name, c := range map[string]struct {
		setup  func()
		broken bool // later appends are refused until restart
	}{
		"fsync": {setup: func() {
			durableStep = func(s string) error {
				if s == "log-fsync" {
					return errors.New("disk gone")
				}
				return nil
			}
		}, broken: true},
		"write": {setup: func() {
			durableStep = func(s string) error {
				if s == "log-write" {
					return errors.New("disk full")
				}
				return nil
			}
		}, broken: true},
		"encryption": {setup: func() { sealCommand = "false" }},
		"database after the append": {setup: func() {
			afterAppend = func() error { return errors.New("database gone") }
		}},
	} {
		t.Run(name, func(t *testing.T) {
			f := open(t)
			me := Viewer{f.owner}
			d := f.doc(f.owner, "D", "x")
			f.publish(d.ID)
			anchor, _ := f.marks()
			c.setup()
			_, err := f.svc.TrashDocument(ctx, me, d.ID, "op-1")
			durableStep, sealCommand, afterAppend = nil, "gpg", func() error { return nil }
			if err == nil {
				t.Fatal("the change succeeded without its log record")
			}
			if n := f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND deleted_at IS NULL AND is_public`, d.ID); n != 1 {
				t.Fatal("the database changed")
			}
			if n := f.count(`SELECT count(*) FROM kb.operations`); n != 0 {
				t.Fatal("the operation id was kept")
			}
			if a, m := f.marks(); a != anchor || m != anchor {
				t.Fatalf("marks moved to %d %d", a, m)
			}
			_, err = f.svc.TrashDocument(ctx, me, d.ID, "op-1")
			if c.broken != (err != nil) {
				t.Fatalf("the next change: %v (broken %t)", err, c.broken)
			}
			if c.broken {
				// A restarted process writes again, past the torn or
				// unconfirmed frame.
				f.svc = f.service()
				if _, err := f.svc.TrashDocument(ctx, me, d.ID, "op-1"); err != nil {
					t.Fatal(err)
				}
			}
			if n := f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND deleted_at IS NOT NULL`, d.ID); n != 1 {
				t.Fatal("the retried change did not stand")
			}
		})
	}
}

// Every change of the service that takes something away from others is in
// the log with its kind; the rest say why not (TestEveryMethodIsClassified).
func TestEveryReducingChangeIsLogged(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	plain := f.subCollection(f.owner, "Thường", "")
	shared := f.doc(f.owner, "Shared", "v1")
	f.publish(shared.ID)
	private := f.doc(f.owner, "Private", "v1")
	toShare := f.doc(f.owner, "To share", "v1")
	gone := f.doc(f.gone, "Of gone", "x")
	cases := []struct {
		name string
		want string // "" when it must log nothing
		run  func() error
	}{
		{"trash", EventTrash, func() error { _, err := f.svc.TrashDocument(ctx, me, private.ID, ""); return err }},
		{"purge", EventPurge, func() error { return f.svc.PurgeFromTrash(ctx, me, private.ID, "") }},
		{"hide a collection", EventHideCollection, func() error {
			_, err := f.svc.SetCollectionHiddenFromAI(ctx, me, plain.ID, true, "")
			return err
		}},
		{"show it again", "", func() error {
			_, err := f.svc.SetCollectionHiddenFromAI(ctx, me, plain.ID, false, "")
			return err
		}},
		{"edit a shared document", EventSharedEdit, func() error {
			_, err := f.svc.EditDocument(ctx, me, shared.ID, Edit{BaseVersion: 1, Title: "Shared", Markdown: "v2"}, "")
			return err
		}},
		{"restore a version of a shared document", EventSharedEdit, func() error {
			_, err := f.svc.RestoreVersion(ctx, me, shared.ID, 1, 2, "")
			return err
		}},
		{"publish", "", func() error { _, err := f.svc.SetPublication(ctx, me, toShare.ID, true, false, ""); return err }},
		{"first share link", "", func() error { _, _, err := f.svc.CreateShareLink(ctx, me, toShare.ID, Share7Days); return err }},
		{"replace the share link", EventRevokeLinks, func() error {
			_, _, err := f.svc.CreateShareLink(ctx, me, toShare.ID, ShareNever)
			return err
		}},
		{"revoke the share link", EventRevokeLinks, func() error { _, err := f.svc.RevokeShareLink(ctx, me, toShare.ID, ""); return err }},
		{"list the public document", "", func() error { _, err := f.svc.SetPublication(ctx, me, toShare.ID, true, true, ""); return err }},
		{"stop listing it", EventNoIndex, func() error { _, err := f.svc.SetPublication(ctx, me, toShare.ID, true, false, ""); return err }},
		{"unpublish", EventUnpublish, func() error { _, err := f.svc.SetPublication(ctx, me, toShare.ID, false, false, ""); return err }},
		{"delete an account", EventDeleteAccount, func() error {
			f.deleteAccount(f.gone)
			_, err := f.svc.DeleteAccount(ctx, f.gone)
			return err
		}},
		{"restore from the trash", "", func() error {
			d := f.doc(f.owner, "Back", "x")
			if _, err := f.svc.TrashDocument(ctx, me, d.ID, ""); err != nil {
				return err
			}
			before := len(f.frames())
			if _, err := f.svc.RestoreFromTrash(ctx, me, d.ID, ""); err != nil {
				return err
			}
			if len(f.frames()) != before {
				return errors.New("restoring from the trash was logged")
			}
			return nil
		}},
	}
	for _, c := range cases {
		before := len(f.events())
		if err := c.run(); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		evs := f.events()
		if c.name == "restore from the trash" {
			continue // its own trash is logged; the restore checked itself
		}
		switch {
		case c.want == "" && len(evs) != before:
			t.Fatalf("%s: logged %v", c.name, evs[before:])
		case c.want != "" && (len(evs) != before+1 || evs[before].Kind != c.want):
			t.Fatalf("%s: logged %v, want one %s", c.name, evs[before:], c.want)
		}
	}
	if f.count(`SELECT count(*) FROM kb.documents WHERE id = $1`, gone.ID) != 0 {
		t.Fatal("the deleted account's document stayed")
	}
	// Editing a document nobody else reads logs nothing.
	solo := f.doc(f.owner, "Solo", "v1")
	before := len(f.events())
	if _, err := f.svc.EditDocument(ctx, me, solo.ID, Edit{BaseVersion: 1, Title: "Solo", Markdown: "v2"}, ""); err != nil {
		t.Fatal(err)
	}
	if len(f.events()) != before {
		t.Fatal("an edit of a private document was logged")
	}
}

// Every exported method of the service is either logged or says why it
// needs no log record. A new method fails here until it is classified.
func TestEveryMethodIsClassified(t *testing.T) {
	logged := map[string]string{
		"TrashDocument":  EventTrash,
		"TrashForAI":     EventTrash,
		"PurgeFromTrash": EventPurge,
		"EditDocument":   EventSharedEdit,
		"RestoreVersion": EventSharedEdit,
		"UploadVersion":  EventSharedEdit,
		"DeleteAccount":  EventDeleteAccount,
		// Hiding from AI; showing again gives back and is not logged.
		"SetDocumentHiddenFromAI":   EventHideDocument,
		"SetCollectionHiddenFromAI": EventHideCollection,
		"RecordChatAIChoice":        EventHideChat,
		"KeepChatAIChoices":         EventHideChat,
		// The fact taken back, or the topic it made sent to the trash.
		"UndoMemory": EventMemoryUndo,
		// Each topic goes to the trash.
		"ForgetMemory": EventTrash,
		// The lines taken out or rewritten, and the merged topics sent to the trash.
		"ApplyMemoryReview": EventMemoryUndo,
		// Pausing and turning sensitive topics off; the other ways give back.
		"SetMemorySettings": EventMemoryPause,
		// Taking a document back, and stopping or replacing its link.
		"SetPublication":  EventUnpublish,
		"CreateShareLink": EventRevokeLinks,
		"RevokeShareLink": EventRevokeLinks,
		"TakeDown":        EventUnpublish,
		// Raising a document to confidential takes its publication and links away.
		"SetClassification": EventUnpublish,
		"CaptureClassify":   EventUnpublish,
		"CaptureTrash":      EventTrash,
	}
	why := map[string]string{
		"ArticleImages":         "read",
		"PublicDocument":        "read",
		"OpenSharedFile":        "read",
		"SharedByToken":         "read",
		"ShareStateOf":          "read",
		"Sitemap":               "read",
		"CollectionsForAI":      "read",
		"FormerCollectionTag":   "read",
		"CreateForAI":           "adds",
		"Capture":               "adds a private document of the owner in «AI ghi», like CreateForAI",
		"MarkReviewed":          "only records when the owner looked at their own document",
		"CaptureUpdate":         "refuses a shared document (ErrShared), so it edits only what nobody else reads",
		"CaptureList":           "read",
		"SetTopicArt":           "the crystal of the owner's own topic branch; nobody's access changes",
		"ListTopicArt":          "read",
		"ListAIRules":           "read",
		"PutAIRule":             "the owner's own AI rule files, never a document; nobody's access changes",
		"ListAIKit":             "read",
		"AIKitHistory":          "read",
		"GetAIKitVersion":       "read",
		"GetAIKitVersionByID":   "read",
		"AIKitReviewQueue":      "read",
		"AIKitMachines":         "read",
		"ProposeAIKit":          "the owner's own plugins, never a document; nobody's access changes",
		"ReviewAIKit":           "the owner's own plugins, never a document; nobody's access changes",
		"DecideAIKit":           "the owner's own plugins, never a document; nobody's access changes",
		"RollbackAIKit":         "the owner's own plugins, never a document; nobody's access changes",
		"DeleteAIKitPlugin":     "the owner's own plugins, never a document; nobody's access changes",
		"ClaimAIKitPublish":     "the owner's own publish lease and plugins; nobody's access changes",
		"AIKitPublished":        "marks the owner's own plugin versions published; nobody's access changes",
		"ReportAIKitMachine":    "what the owner's own machine runs; nobody's access changes",
		"CreatedForAI":          "read",
		"EditedForAI":           "read",
		"EditForAI":             "refuses a shared document (ErrShared), so it edits only what nobody else reads",
		"ListForAI":             "read",
		"MemoryForAI":           "read",
		"ReviewMemoryForAI":     "read",
		"Remember":              "adds a fact; taking it back is UndoMemory, which is logged",
		"RestoreForAI":          "gives back to the owner; only taking away is logged",
		"SaveMessageForAI":      "adds",
		"SetTagsForAI":          "labels; nobody's access changes",
		"CollectObjects":        "deletes objects of rows a logged change already deleted",
		"CreateDocument":        "adds",
		"DocumentLinks":         "read",
		"EnableExtraction":      "configuration",
		"EnableFiles":           "configuration",
		"ExtractNext":           "the derived text of a stored file; nobody's access changes",
		"ForAI":                 "read",
		"IndexStale":            "the derived index of committed content",
		"RunExtraction":         "runs ExtractNext",
		"Search":                "read",
		"SuggestTags":           "read",
		"SearchForAI":           "read",
		"CandidatesForAI":       "read",
		"PassagesForAI":         "read",
		"MeaningHitsForAI":      "read",
		"SendToAI":              "read",
		"EnablePrivacyLog":      "configuration",
		"ExportAccount":         "read",
		"FileText":              "read",
		"GetDocument":           "read",
		"GetMemory":             "read",
		"MemorySyncMachines":    "read",
		"ReportMemorySync":      "records counts of a machine's memory sync and its lease; takes nothing from what AI or a share reads",
		"EnableIntel":           "configuration",
		"AddIntel":              "adds the owner's own security news, which nobody else reads",
		"ListIntel":             "read",
		"GetIntel":              "read",
		"MarkIntelRead":         "the owner's own read mark; nobody's access changes",
		"IntelSources":          "read",
		"OwnMachines":           "read",
		"IntelSourcesForReader": "read",
		"SetIntelSource":        "the owner's own list of chats their machine reads; nobody's access changes",
		"SetIntelReader":        "the owner's own choice of machine; nobody's access changes",
		"ReportIntelSources":    "read positions and states of the owner's own sources; nobody's access changes",
		"ImportIntelSources":    "adds the owner's own sources from their machine; nobody's access changes",
		"EnableArch":            "configuration",
		"SetArchJoiner":         "configuration",
		"ArchSources":           "read",
		"ArchSourcesForReader":  "read",
		"CheckArchReader":       "read",
		"SetArchReader":         "the owner's own choice of machine; nobody's access changes",
		"SetArchKeywords":       "the owner's own seed keywords; nobody's access changes",
		"AddArchSource":         "adds to the owner's own list of sources; nobody's access changes",
		"OverrideArchSource":    "the owner's own decision on their own source; nobody's access changes",
		"ReportArchSources":     "read positions and counts of the owner's own sources; nobody's access changes",
		"AddArchCandidates":     "adds candidates to the owner's own list of sources; nobody's access changes",
		"DecideArchSource":      "the Advisor's decision on the owner's own source; nobody's access changes",
		"RecordArchChannel":     "the result of joining or leaving a channel for the owner's own source; nobody's access changes",
		"AddArchItems":          "adds the owner's own architecture news, which nobody else reads",
		"ArchItemsToTranslate":  "read",
		"TranslateArchItems":    "the Vietnamese of the owner's own architecture news, which nobody else reads; nobody's access changes",
		"ListArchItems":         "read",
		"GetArchItem":           "read",
		"NewsOwners":            "read",
		"IsNewsOwner":           "read",
		"NewsReader":            "read",
		"MarkArchItemsRead":     "the owner's own read marks; nobody's access changes",
		"ArchItemsRecent":       "read",
		"ArchNotes":             "read",
		"ArchNotesCurrent":      "read",
		"SaveArchNotes":         "AI-made private notes of the owner (new documents and new versions; older text stays restorable), never shared ones, so nobody's access changes",
		"GetVersion":            "read",
		"ImportArticleImage":    "adds (the import)",
		"Import":                "adds into an empty schema (the import); nothing it leaves unshared was ever shared by the chat",
		"ImportState":           "read",
		"PlanImport":            "read",
		"VerifyImport":          "read; marks the import run verified",
		"ListCollections":       "read",
		"ListMyDocuments":       "read",
		"ListPins":              "read",
		"ListTrash":             "read",
		"ListVersions":          "read",
		"OpenFile":              "read",
		"OpenViewablePDF":       "read",
		"OpenLegacyImage":       "read",
		"PurgeExpired":          "deletes only past the time a logged trash gives, which a restored copy keeps (TestPurgeExpiredAfterReplay)",
		"RestoreFromTrash":      "gives back to the owner; only taking away is logged",
		"RunHousekeeping":       "runs PurgeExpired and CollectObjects, classified on their own",
		"SaveFromMessage":       "adds",
		"SetPinned":             "the viewer's own list; nothing of others changes",
		"SetScope":              "the shelf is the owner's own grouping, apart from who reads",
		"SetTags":               "labels; nobody's access changes",
		"StatFile":              "read",
		"Status":                "read",
		"UploadFile":            "adds",
		"ViewablePDF":           "read; it keeps the check derived from a stored PDF's bytes, nobody's access changes",
	}
	typ := reflect.TypeFor[*Service]()
	for i := range typ.NumMethod() {
		name := typ.Method(i).Name
		_, l := logged[name]
		_, w := why[name]
		if l == w {
			t.Errorf("%s: classify it as logged or give why not (logged %t, reason %t)", name, l, w)
		}
	}
	for name := range logged {
		if _, ok := typ.MethodByName(name); !ok {
			t.Errorf("%s is listed but gone", name)
		}
	}
	for name := range why {
		if _, ok := typ.MethodByName(name); !ok {
			t.Errorf("%s is listed but gone", name)
		}
	}
}

// A damaged log keeps the knowledge base closed: no write, nobody but each
// owner reads.
func TestDamagedLogClosesTheKnowledgeBase(t *testing.T) {
	ctx := context.Background()
	for name, damage := range map[string]func(path string, b []byte) []byte{
		"one bit":        func(_ string, b []byte) []byte { b[len(b)/3] ^= 1; return b },
		"lost end":       func(_ string, b []byte) []byte { return b[:len(b)/2] },
		"file gone":      func(path string, _ []byte) []byte { return nil },
		"frames swapped": nil,
	} {
		t.Run(name, func(t *testing.T) {
			f := open(t)
			me := Viewer{f.owner}
			pub := f.doc(f.owner, "Public", "x")
			f.publish(pub.ID)
			for range 2 {
				d := f.doc(f.owner, "D", "x")
				if _, err := f.svc.TrashDocument(ctx, me, d.ID, ""); err != nil {
					t.Fatal(err)
				}
			}
			names, _ := segments(f.logDir)
			b, err := os.ReadFile(names[0])
			if err != nil {
				t.Fatal(err)
			}
			if damage == nil {
				fs, _, _ := parseFrames(b)
				var out []byte
				for _, i := range []int{0, 1, 3, 2} {
					out = append(out, rawFrame(fs[i])...)
				}
				b = out
			} else {
				b = damage(names[0], b)
			}
			if b == nil {
				err = os.Remove(names[0])
			} else {
				err = os.WriteFile(names[0], b, 0o600)
			}
			if err != nil {
				t.Fatal(err)
			}
			svc := f.service()
			if f.guestSees(svc, pub.ID) {
				t.Fatal("a guest reads while the log is damaged")
			}
			if _, err := svc.GetDocument(ctx, me, pub.ID); err != nil {
				t.Fatalf("the owner reads: %v", err)
			}
			if _, err := svc.CreateDocument(ctx, me, NewDocument{Title: "N", Markdown: "x", Kind: "note", Lang: "vi"}, ""); !errors.Is(err, ErrClosed) {
				t.Fatalf("a write while the log is damaged: %v", err)
			}
		})
	}
}

// rawFrame writes a parsed frame back as bytes.
func rawFrame(f frame) []byte {
	var b bytes.Buffer
	b.WriteString(frameMagic)
	b.WriteByte(f.kind)
	var n [8]byte
	for _, v := range []int64{f.seq, f.base} {
		for i := range 8 {
			n[i] = byte(uint64(v) >> (56 - 8*i))
		}
		b.Write(n[:])
	}
	b.Write(f.prev)
	b.Write(f.key)
	size := len(f.body)
	b.Write([]byte{byte(size >> 24), byte(size >> 16), byte(size >> 8), byte(size)})
	b.Write(f.body)
	b.Write(f.hash)
	return b.Bytes()
}

// The recipient is a public key file; a secret key or a file gpg cannot
// use is refused at start.
func TestPrivacyLogRecipient(t *testing.T) {
	dir := t.TempDir()
	secret := filepath.Join(dir, "secret.asc")
	if err := os.WriteFile(secret, []byte("-----BEGIN PGP PRIVATE KEY BLOCK-----\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	junk := filepath.Join(dir, "junk.asc")
	if err := os.WriteFile(junk, []byte("not a key"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, c := range []LogConfig{
		{Dir: "relative", Recipient: testKeys(t).recipient},
		{Dir: filepath.Join(dir, "log"), Recipient: "relative.asc"},
		{Dir: filepath.Join(dir, "log"), Recipient: secret},
		{Dir: filepath.Join(dir, "log"), Recipient: junk},
		{Dir: filepath.Join(dir, "log"), Recipient: filepath.Join(dir, "missing.asc")},
	} {
		if _, err := openPrivacyLog(c); err == nil {
			t.Errorf("%+v was accepted", c)
		}
	}
	if _, err := openPrivacyLog(LogConfig{Dir: filepath.Join(dir, "log"), Recipient: testKeys(t).recipient}); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(segmentName(1), "0000") {
		t.Fatal(segmentName(1))
	}
}
