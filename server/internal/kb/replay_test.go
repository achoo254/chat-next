package kb

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

// restart is a new process with file storage.
func (e *fileEnv) restart() {
	e.t.Helper()
	e.svc = e.service()
	if err := e.svc.EnableFiles(FilesConfig{Objects: e.objects, TempDir: e.temp}); err != nil {
		e.t.Fatal(err)
	}
}

// backupObjects copies the stored objects as the off-server backup's
// restore leaves them (<prefix>/<xx>/<name>).
func (e *fileEnv) backupObjects() string {
	e.t.Helper()
	src := filepath.Join(e.root, "objects")
	dst := e.t.TempDir()
	err := filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, path)
		if d.IsDir() {
			return os.MkdirAll(filepath.Join(dst, rel), 0o700)
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(dst, rel), b, 0o600)
	})
	if err != nil {
		e.t.Fatal(err)
	}
	return dst
}

// chatChecksum sums rows of chat tables a knowledge base restore must not
// touch.
func (f *fixture) chatChecksum() int {
	return f.count(`SELECT (SELECT coalesce(sum(hashtext(row_to_json(u)::text)), 0) FROM users u)::bigint
		# (SELECT count(*) FROM chats)::bigint`)
}

func (f *fixture) replay(opts ReplayOptions) ReplayReport {
	f.t.Helper()
	rep, err := Replay(context.Background(), f.st.Pool(), tenant, f.logConfig(), opts)
	if err != nil {
		f.t.Fatalf("replay: %v (%+v)", err, rep)
	}
	return rep
}

// A restore of schema kb alone brings back what was trashed, purged, in a
// collection hidden since, edited while shared and deleted with its
// account. Until the log is applied the knowledge base serves only owners
// and takes no write; after it, none of that is open again, the purged
// file's object is gone again, and the chat's own tables never changed.
func TestRestoreKnowledgeBaseAloneAndReplay(t *testing.T) {
	tools := pgTools(t)
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	public := func(title string, owner int64) Document {
		d := e.doc(owner, title, "v1")
		e.publish(d.ID)
		return d
	}
	keep, toTrash, toHide, edited := public("Keep", e.owner), public("Trash", e.owner), public("Hide", e.owner), public("Edited", e.owner)
	ofGone := public("Of gone", e.gone)
	stored := e.mustUpload(me, "purge.md", []byte("# Bỏ hẳn\n"))
	toPurge := stored.Document
	e.publish(toPurge.ID)
	hidden := e.subCollection(e.owner, "Ẩn", "")
	e.place(toHide.ID, hidden.ID)
	dump := e.dump(tools)
	objects := e.backupObjects()

	// After the backup.
	if _, err := e.svc.TrashDocument(ctx, me, toTrash.ID, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.TrashDocument(ctx, me, toPurge.ID, ""); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.PurgeFromTrash(ctx, me, toPurge.ID, ""); err != nil {
		t.Fatal(err)
	}
	purgedKey := stored.File.ID
	if e.count(`SELECT count(*) FROM kb.files WHERE id = $1`, purgedKey) != 0 {
		t.Fatal("the purged file stayed")
	}
	if _, err := e.svc.SetCollectionHiddenFromAI(ctx, me, hidden.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.EditDocument(ctx, me, edited.ID, Edit{BaseVersion: 1, Title: "Edited", Markdown: "v2 without the secret"}, ""); err != nil {
		t.Fatal(err)
	}
	e.deleteAccount(e.gone)
	if _, err := e.svc.DeleteAccount(ctx, e.gone); err != nil {
		t.Fatal(err)
	}
	chat := e.chatChecksum()
	objectsBefore := e.kbObjects()

	aside, err := RestoreSchema(ctx, tools, dump, e.url, testClock)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(aside, "kb_void_") {
		t.Fatalf("set aside as %q", aside)
	}
	if err := Migrate(ctx, e.url, quiet()); err != nil {
		t.Fatal(err)
	}
	res, err := RestoreObjects(ctx, e.st.Pool(), e.fs, objects)
	if err != nil || res.Restored != 1 || res.Present != 0 {
		t.Fatalf("objects: %+v %v", res, err)
	}
	if e.chatChecksum() != chat {
		t.Fatal("the restore changed chat tables")
	}
	e.restart()
	for _, d := range []Document{keep, toTrash, toPurge, ofGone} {
		if e.guestSees(e.svc, d.ID) {
			t.Fatalf("%s is served before the log is applied", d.Title)
		}
	}
	if _, err := e.svc.GetDocument(ctx, me, toTrash.ID); err != nil {
		t.Fatalf("the owner reads the restored copy: %v", err)
	}
	if _, err := e.svc.CreateDocument(ctx, me, NewDocument{Title: "N", Markdown: "x", Kind: "note", Lang: "vi"}, ""); !errors.Is(err, ErrClosed) {
		t.Fatalf("a write before the log is applied: %v", err)
	}
	if _, err := e.svc.DeleteAccount(ctx, e.gone); !errors.Is(err, ErrClosed) {
		t.Fatalf("an account deletion before the log is applied: %v", err)
	}

	rep := e.replay(ReplayOptions{GnupgHome: testKeys(t).home, KBOnly: true})
	if !rep.Open || !rep.Complete || rep.AllPrivate || rep.Applied[EventTrash] != 2 || rep.Applied[EventPurge] != 1 ||
		rep.Applied[EventMoveDocument] != 1 || rep.Applied[EventSharedEdit] != 1 || rep.Applied[EventDeleteAccount] != 1 {
		t.Fatalf("report %+v", rep)
	}
	e.restart()
	if !e.guestSees(e.svc, keep.ID) {
		t.Fatal("the document nothing took away is not served again")
	}
	for _, d := range []Document{toTrash, toPurge, ofGone, edited} {
		if e.guestSees(e.svc, d.ID) {
			t.Fatalf("%s is open again", d.Title)
		}
	}
	if e.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND deleted_at = $2`, toTrash.ID, testClock) != 1 {
		t.Fatal("the trashed document is not in the trash since its time")
	}
	if e.count(`SELECT count(*) FROM kb.documents WHERE id = ANY($1::uuid[])`, []string{toPurge.ID, ofGone.ID}) != 0 {
		t.Fatal("purged or deleted documents came back")
	}
	if e.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND collection_id = $2 AND kb.ai_hidden(id)`, toHide.ID, hidden.ID) != 1 {
		t.Fatal("hiding the collection was lost")
	}
	if _, err := e.svc.CollectObjects(ctx); err != nil {
		t.Fatal(err)
	}
	if e.kbObjects() != objectsBefore {
		t.Fatalf("%d objects, want %d: the purged file's object came back", e.kbObjects(), objectsBefore)
	}
	if a, m := e.marks(); a != m || a != rep.Until {
		t.Fatalf("marks %d %d, end %d", a, m, rep.Until)
	}
	// Writes work again and continue the chain; a second replay changes
	// nothing.
	if _, err := e.svc.TrashDocument(ctx, me, keep.ID, ""); err != nil {
		t.Fatal(err)
	}
	if rep := e.replay(ReplayOptions{GnupgHome: testKeys(t).home, KBOnly: true}); !rep.Open || len(rep.Applied) != 0 {
		t.Fatalf("second replay %+v", rep)
	}
	// The set-aside schema goes after its time.
	e.clock = e.clock.Add((VoidRetentionDays + 1) * day)
	e.restart()
	if r, err := e.svc.PurgeExpired(ctx); err != nil || r.Voids != 1 {
		t.Fatalf("purge expired: %+v %v", r, err)
	}
}

// wholeRestore stands for a restore of the whole database to the moment
// when the marks were at seq and hash: undo brings the rows back.
func (f *fixture) wholeRestore(seq int64, hash []byte, undo string, args ...any) {
	f.t.Helper()
	f.exec(undo, args...)
	f.exec(`UPDATE kb_anchor SET log_seq = $1, log_hash = $2`, seq, hash)
	f.exec(`UPDATE kb.log_mark SET log_seq = $1, log_hash = $2`, seq, hash)
}

func (f *fixture) markNow() (int64, []byte) {
	f.t.Helper()
	var seq int64
	var hash []byte
	if err := f.st.Pool().QueryRow(context.Background(), `SELECT log_seq, log_hash FROM kb_anchor`).Scan(&seq, &hash); err != nil {
		f.t.Fatal(err)
	}
	return seq, hash
}

// A restore of the whole database over the log is seen by the running
// process and by a new one: closed until the log is applied.
func TestWholeRestoreClosesUntilReplay(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	x := f.doc(f.owner, "X", "x")
	f.publish(x.ID)
	seq, hash := f.markNow()
	if _, err := f.svc.TrashDocument(ctx, me, x.ID, ""); err != nil {
		t.Fatal(err)
	}
	f.wholeRestore(seq, hash, `UPDATE kb.documents SET deleted_at = NULL WHERE id = $1`, x.ID)
	for name, svc := range map[string]*Service{"running": f.svc, "restarted": f.service()} {
		if f.guestSees(svc, x.ID) {
			t.Fatalf("%s process serves the old copy", name)
		}
		if _, err := svc.CreateDocument(ctx, me, NewDocument{Title: "N", Markdown: "x", Kind: "note", Lang: "vi"}, ""); !errors.Is(err, ErrClosed) {
			t.Fatalf("%s process writes on the old copy: %v", name, err)
		}
	}
	rep := f.replay(ReplayOptions{GnupgHome: testKeys(t).home})
	if !rep.Open || rep.Applied[EventTrash] != 1 {
		t.Fatalf("report %+v", rep)
	}
	if f.guestSees(f.svc, x.ID) || f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND deleted_at IS NOT NULL`, x.ID) != 1 {
		t.Fatal("the trashed document is open again")
	}
	if _, err := f.svc.CreateDocument(ctx, me, NewDocument{Title: "N", Markdown: "x", Kind: "note", Lang: "vi"}, ""); err != nil {
		t.Fatalf("after the replay: %v", err)
	}
}

// A whole restore whose log lost its end looks complete to the server
// alone; the mark of the off-server copy shows the loss and the knowledge
// base stays closed with everything made private.
func TestLostEndWithOffsiteMarkStaysClosed(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	y, x := f.doc(f.owner, "Y", "x"), f.doc(f.owner, "X", "x")
	f.publish(x.ID)
	if _, err := f.svc.TrashDocument(ctx, me, y.ID, ""); err != nil {
		t.Fatal(err)
	}
	seq, hash := f.markNow()
	names, _ := segments(f.logDir)
	kept, err := os.ReadFile(names[0])
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.TrashDocument(ctx, me, x.ID, ""); err != nil {
		t.Fatal(err)
	}
	frames := f.frames()
	offsite := frames[len(frames)-1]
	// The server loses its disk's last writes and the database goes back.
	if err := os.WriteFile(names[0], kept, 0o600); err != nil {
		t.Fatal(err)
	}
	f.wholeRestore(seq, hash, `UPDATE kb.documents SET deleted_at = NULL WHERE id = $1`, x.ID)
	svc := f.service()
	if !f.guestSees(svc, x.ID) {
		t.Fatal("expected the server alone not to notice (this is what the off-server mark is for)")
	}
	if rep := f.replay(ReplayOptions{GnupgHome: testKeys(t).home}); !rep.Complete || !rep.Open {
		t.Fatalf("without the off-server mark: %+v", rep)
	}
	// With it: closed, everything private.
	f.wholeRestore(seq, hash, `UPDATE kb.documents SET deleted_at = NULL, is_public = true WHERE id = $1`, x.ID)
	rep := f.replay(ReplayOptions{GnupgHome: testKeys(t).home, MinSeq: offsite.seq, MinHash: offsite.hash})
	if rep.Open || rep.Complete || !rep.AllPrivate || rep.Closed == "" {
		t.Fatalf("report %+v", rep)
	}
	svc = f.service()
	if f.guestSees(svc, x.ID) {
		t.Fatal("the document is served after the loss was found")
	}
	if _, err := svc.GetDocument(ctx, me, x.ID); err != nil {
		t.Fatalf("the owner reads: %v", err)
	}
	if _, err := svc.CreateDocument(ctx, me, NewDocument{Title: "N", Markdown: "x", Kind: "note", Lang: "vi"}, ""); !errors.Is(err, ErrClosed) {
		t.Fatalf("a write while closed: %v", err)
	}
	// A mark the log holds under another hash (the log was replaced) is a
	// loss too.
	f2 := open(t)
	if _, err := f2.svc.TrashDocument(ctx, Viewer{f2.owner}, f2.doc(f2.owner, "Z", "x").ID, ""); err != nil {
		t.Fatal(err)
	}
	last := f2.frames()[1]
	if rep := f2.replay(ReplayOptions{GnupgHome: testKeys(t).home, MinSeq: last.seq, MinHash: offsite.hash}); rep.Complete || rep.Open {
		t.Fatalf("an off-server frame of another chain: %+v", rep)
	}
	// Running it again keeps it closed.
	if rep := f.replay(ReplayOptions{GnupgHome: testKeys(t).home, MinSeq: offsite.seq, MinHash: offsite.hash}); rep.Open {
		t.Fatalf("second replay opened: %+v", rep)
	}
}

// Without the key nothing can be read: everything is made private and the
// knowledge base stays closed; found again, the key opens it. Another key,
// or an event kind this binary does not know, changes nothing.
func TestReplayKeyLostWrongKeyUnknownEvent(t *testing.T) {
	ctx := context.Background()
	setup := func(t *testing.T) (*fixture, Document) {
		f := open(t)
		x := f.doc(f.owner, "X", "x")
		f.publish(x.ID)
		seq, hash := f.markNow()
		if _, err := f.svc.TrashDocument(ctx, Viewer{f.owner}, x.ID, ""); err != nil {
			t.Fatal(err)
		}
		f.wholeRestore(seq, hash, `UPDATE kb.documents SET deleted_at = NULL WHERE id = $1`, x.ID)
		return f, x
	}
	t.Run("key lost, then found", func(t *testing.T) {
		f, x := setup(t)
		rep := f.replay(ReplayOptions{})
		if rep.Open || !rep.AllPrivate || rep.Closed == "" {
			t.Fatalf("report %+v", rep)
		}
		if f.guestSees(f.service(), x.ID) {
			t.Fatal("served without the key")
		}
		if rep := f.replay(ReplayOptions{GnupgHome: testKeys(t).home}); !rep.Open || rep.Applied[EventTrash] != 1 {
			t.Fatalf("with the key found: %+v", rep)
		}
	})
	t.Run("wrong key", func(t *testing.T) {
		f, x := setup(t)
		_, err := Replay(ctx, f.st.Pool(), tenant, f.logConfig(), ReplayOptions{GnupgHome: otherKey(t).home})
		if !errors.Is(err, ErrLogDamaged) {
			t.Fatalf("another key: %v", err)
		}
		if f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND deleted_at IS NULL AND is_public`, x.ID) != 1 {
			t.Fatal("a failed replay changed the database")
		}
		if f.guestSees(f.service(), x.ID) {
			t.Fatal("served after a failed replay")
		}
	})
	t.Run("unknown event", func(t *testing.T) {
		f, x := setup(t)
		if _, err := f.svc.log.append(ctx, frameEvent, 2, 0, nil, &Event{Kind: "future-kind", Doc: x.ID}); err != nil {
			t.Fatal(err)
		}
		_, err := Replay(ctx, f.st.Pool(), tenant, f.logConfig(), ReplayOptions{GnupgHome: testKeys(t).home})
		if !errors.Is(err, ErrLogDamaged) || !strings.Contains(err.Error(), "future-kind") {
			t.Fatalf("unknown event: %v", err)
		}
		if f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND deleted_at IS NULL`, x.ID) != 1 {
			t.Fatal("a failed replay changed the database")
		}
	})
}

// A purge whose transaction never committed is softened, not replayed: the
// owner was never told the document was gone.
func TestUncommittedPurgeIsSoftened(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	x := f.doc(f.owner, "X", "x")
	f.publish(x.ID)
	if _, err := f.svc.TrashDocument(ctx, me, x.ID, ""); err != nil {
		t.Fatal(err)
	}
	afterAppend = func() error { return errors.New("database gone") }
	err := f.svc.PurgeFromTrash(ctx, me, x.ID, "")
	afterAppend = func() error { return nil }
	if err == nil {
		t.Fatal("the purge succeeded")
	}
	// The schema alone is restored to before the trash (its mark 0).
	f.exec(`UPDATE kb.documents SET deleted_at = NULL WHERE id = $1`, x.ID)
	f.exec(`UPDATE kb.log_mark SET log_seq = 0, log_hash = ''`)
	rep := f.replay(ReplayOptions{GnupgHome: testKeys(t).home, KBOnly: true})
	if !rep.Open || rep.Softened != 1 || rep.Applied[EventTrash] != 1 {
		t.Fatalf("report %+v", rep)
	}
	if f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND NOT is_public AND hidden_from_ai`, x.ID) != 1 {
		t.Fatal("the uncommitted purge was not softened")
	}
}

// A document trashed before the backup's time leaves for good on the same
// day after the replay as it would have.
func TestPurgeExpiredAfterReplay(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	x := f.doc(f.owner, "X", "x")
	seq, hash := f.markNow()
	if _, err := f.svc.TrashDocument(ctx, Viewer{f.owner}, x.ID, ""); err != nil {
		t.Fatal(err)
	}
	f.wholeRestore(seq, hash, `UPDATE kb.documents SET deleted_at = NULL WHERE id = $1`, x.ID)
	if rep := f.replay(ReplayOptions{GnupgHome: testKeys(t).home}); !rep.Open {
		t.Fatalf("report %+v", rep)
	}
	f.clock = f.clock.Add((TrashDays + 1) * day)
	f.svc = f.service()
	if r, err := f.svc.PurgeExpired(ctx); err != nil || r.Documents != 1 {
		t.Fatalf("purge expired: %+v %v", r, err)
	}
}

// A damaged log after a restore of schema kb alone: everything is made
// private, the deleted accounts (known from the present users) lose their
// data, a new chain starts past every used number, and the knowledge base
// opens.
func TestDamagedLogAfterRestoreAloneStartsAgain(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	x, y := f.doc(f.owner, "X", "x"), f.doc(f.gone, "Of gone", "x")
	f.publish(x.ID)
	f.publish(y.ID)
	if _, err := f.svc.TrashDocument(ctx, me, f.doc(f.owner, "T", "x").ID, ""); err != nil {
		t.Fatal(err)
	}
	f.deleteAccount(f.gone)
	names, _ := segments(f.logDir)
	b, _ := os.ReadFile(names[0])
	b[frameHeaderSize+10] ^= 1 // inside the first frame
	if err := os.WriteFile(names[0], b, 0o600); err != nil {
		t.Fatal(err)
	}
	f.exec(`UPDATE kb.log_mark SET log_seq = 0, log_hash = ''`)
	rep := f.replay(ReplayOptions{GnupgHome: testKeys(t).home, KBOnly: true})
	if !rep.Open || rep.Complete || !rep.AllPrivate || !rep.Reset || rep.AccountsDeleted != 1 || rep.Until < 2 {
		t.Fatalf("report %+v", rep)
	}
	svc := f.service()
	if f.guestSees(svc, x.ID) || f.count(`SELECT count(*) FROM kb.documents WHERE id = $1`, y.ID) != 0 {
		t.Fatal("not everything was taken away")
	}
	if _, err := svc.TrashDocument(ctx, me, x.ID, ""); err != nil {
		t.Fatalf("a write on the new chain: %v", err)
	}
	if _, err := os.Stat(filepath.Join(f.logDir, "gnupg")); err != nil {
		t.Fatal(err)
	}
	aside, _ := filepath.Glob(filepath.Join(f.logDir, "damaged-*", "*.log"))
	if len(aside) != 1 {
		t.Fatalf("the damaged file was not kept: %v", aside)
	}
}

// An event about a collection people made, logged before migration 0022
// removed it, still hides its documents on a replay: the migration kept
// the collection's id on each of them. A move of a document into a
// collection that is gone hides the document itself.
func TestReplayOfAFormerCollection(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	former, other := newUUID(), newUUID()
	in := f.doc(f.owner, "Was in it", "x")
	below := f.doc(f.owner, "Was below it", "x")
	elsewhere := f.doc(f.owner, "Elsewhere", "x")
	moved := f.doc(f.owner, "Moved", "x")
	f.exec(`UPDATE kb.documents SET former_collections = jsonb_build_array(jsonb_build_object('id', $2::text, 'name', 'A', 'tag', 'A')) WHERE id = $1`, in.ID, former)
	f.exec(`UPDATE kb.documents SET former_collections = jsonb_build_array(jsonb_build_object('id', $3::text, 'name', 'B', 'tag', 'B'),
		jsonb_build_object('id', $2::text, 'name', 'A', 'tag', 'A')) WHERE id = $1`, below.ID, former, other)
	f.exec(`UPDATE kb.documents SET former_collections = jsonb_build_array(jsonb_build_object('id', $2::text, 'name', 'C', 'tag', 'C')) WHERE id = $1`, elsewhere.ID, newUUID())
	err := pgx.BeginFunc(ctx, f.st.Pool(), func(tx pgx.Tx) error {
		rep := ReplayReport{Applied: map[string]int{}}
		for _, ev := range []Event{
			{Kind: EventHideCollection, Coll: former, At: testClock.Unix()},
			{Kind: EventMoveCollection, Coll: other, To: newUUID(), At: testClock.Unix()},
			{Kind: EventMoveDocument, Doc: moved.ID, To: newUUID(), At: testClock.Unix()},
		} {
			if err := applyEvent(ctx, tx, tenant, ev, true, true, &rep); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range []Document{in, below, moved} {
		if f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND hidden_from_ai`, d.ID) != 1 {
			t.Errorf("%s is not hidden", d.Title)
		}
	}
	if f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND hidden_from_ai`, elsewhere.ID) != 0 {
		t.Error("a document of another former collection was hidden")
	}
}
