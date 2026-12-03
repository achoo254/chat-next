package kb

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"
)

func TestStatusFollowsSwitch(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	st, err := f.svc.Status(ctx)
	if err != nil || st.State != "" || st.Readable || st.Writable || st.Shared {
		t.Fatalf("no state file: %+v %v", st, err)
	}
	for _, c := range []struct {
		to                         State
		readable, writable, shared bool
	}{
		{StateLegacy, false, false, false},
		{StateFrozen, false, false, false},
		{StateChatRead, true, false, true},
		{StateChat, true, true, true},
	} {
		f.to(c.to)
		st, err := f.svc.Status(ctx)
		if err != nil || st.State != c.to || st.Readable != c.readable || st.Writable != c.writable || st.Shared != c.shared || st.FilesEnabled {
			t.Fatalf("%s: %+v %v", c.to, st, err)
		}
	}
	// The hold: each owner still reads; no writes, nothing shared.
	f.hold(true)
	st, err = f.svc.Status(ctx)
	if err != nil || !st.Hold || !st.Readable || st.Writable || st.Shared {
		t.Fatalf("hold: %+v %v", st, err)
	}
	f.hold(false)
	// A database whose anchor differs from the file closes everything.
	f.exec(`UPDATE public.kb_anchor SET switch_epoch = switch_epoch + 1`)
	st, err = f.svc.Status(ctx)
	if err != nil || st.Readable || st.Writable || st.Shared {
		t.Fatalf("anchor differs: %+v %v", st, err)
	}
	f.exec(`UPDATE public.kb_anchor SET switch_epoch = switch_epoch - 1`)
	// A schema kb that does not hold the end of the privacy log: owners
	// read, nothing is written or shared.
	f.exec(`UPDATE kb.log_mark SET log_seq = log_seq + 1`)
	st, err = f.svc.Status(ctx)
	if err != nil || !st.Readable || st.Writable || st.Shared {
		t.Fatalf("log marks differ: %+v %v", st, err)
	}
	f.exec(`UPDATE kb.log_mark SET log_seq = log_seq - 1`)
	// A damaged state file closes everything.
	if err := os.WriteFile(f.path, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if st, err := f.svc.Status(ctx); err != nil || st.State != "" || st.Readable {
		t.Fatalf("damaged file: %+v %v", st, err)
	}
}

func TestDocumentCarriesFileAndSources(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	note := e.doc(e.owner, "Ghi chú", "chữ")
	if note.File != nil {
		t.Fatalf("a note has no file: %+v", note.File)
	}
	pdf := []byte("%PDF-1.7\nbáo cáo")
	sf := e.mustUpload(me, "Báo cáo.pdf", pdf)
	if sf.Document.File == nil || sf.Document.File.ID != sf.File.ID || sf.Document.File.Size != int64(len(pdf)) || sf.Document.File.MIME != "application/pdf" {
		t.Fatalf("the stored document does not carry its file: %+v", sf.Document.File)
	}
	docs, err := e.svc.ListMyDocuments(ctx, me, "")
	if err != nil || len(docs) != 2 {
		t.Fatalf("list: %v %v", docs, err)
	}
	for _, d := range docs {
		if (d.ID == sf.Document.ID) != (d.File != nil) {
			t.Fatalf("listed file of %s: %+v", d.Title, d.File)
		}
	}
	// A new text version without a file: the document no longer carries
	// the old one.
	edited, err := e.svc.EditDocument(ctx, me, sf.Document.ID, Edit{BaseVersion: 1, Title: "Báo cáo.pdf", Markdown: "ghi chú"}, "")
	if err != nil || edited.File != nil {
		t.Fatalf("edited: %+v %v", edited.File, err)
	}

	// StatFile follows the read rule of OpenFile.
	if fi, err := e.svc.StatFile(ctx, me, sf.File.ID); err != nil || fi.ID != sf.File.ID {
		t.Fatalf("stat own file: %+v %v", fi, err)
	}
	_, err = e.svc.StatFile(ctx, Viewer{e.other}, sf.File.ID)
	isErr(t, err, ErrNotFound, "stat another's file")
	_, err = e.svc.StatFile(ctx, Viewer{e.operator}, sf.File.ID)
	isErr(t, err, ErrNotFound, "stat as an operator")

	// Sources: the saver sees where it came from; nobody else does.
	c := e.chat(e.owner)
	e.message(c, 1, e.owner, "lưu tin này")
	saved, err := e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 1}, "")
	if err != nil {
		t.Fatal(err)
	}
	got, err := e.svc.GetDocument(ctx, me, saved.Document.ID)
	if err != nil || len(got.Sources) != 1 || got.Sources[0].ChatID != c || got.Sources[0].Seq != 1 {
		t.Fatalf("sources: %+v %v", got.Sources, err)
	}
	e.publish(saved.Document.ID)
	got, err = e.svc.GetDocument(ctx, Viewer{e.other}, saved.Document.ID)
	if err != nil || len(got.Sources) != 0 {
		t.Fatalf("another reader sees sources: %+v %v", got.Sources, err)
	}
}

func TestSaveFileKeepsCaption(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	c := e.chat(e.owner)
	key := e.chatFile(e.owner, "Hợp đồng.pdf", []byte("%PDF-1.7\nhợp đồng"))
	e.message(c, 1, e.owner, "  Bản ký ngày 1/12, giữ kỹ  ")
	e.attach(c, 1, key)
	saved, err := e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 1, File: true}, "")
	if err != nil || saved.File == nil {
		t.Fatalf("save: %+v %v", saved, err)
	}
	got, err := e.svc.GetDocument(ctx, me, saved.Document.ID)
	if err != nil || got.Markdown != "Bản ký ngày 1/12, giữ kỹ" || got.File == nil || got.File.ID != saved.File.ID {
		t.Fatalf("the caption is not the note: %q %+v %v", got.Markdown, got.File, err)
	}
	// Without a caption the document holds the file alone.
	key2 := e.chatFile(e.owner, "Phụ lục.pdf", []byte("%PDF-1.7\nphụ lục"))
	e.message(c, 2, e.owner, "")
	e.attach(c, 2, key2)
	bare, err := e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 2, File: true}, "")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := e.svc.GetDocument(ctx, me, bare.Document.ID); err != nil || got.Markdown != "" {
		t.Fatalf("no caption: %q %v", got.Markdown, err)
	}
	if n := e.count(`SELECT count(*) FROM kb.versions WHERE document_id = $1 AND markdown IS NULL`, bare.Document.ID); n != 1 {
		t.Fatalf("an empty caption is stored as text: %d", n)
	}
}

func TestCheckUpload(t *testing.T) {
	name, err := CheckUpload(NewFile{Name: "a/b/Bảng.xlsx"}, 100, "op-1")
	if err != nil || name != "Bảng.xlsx" {
		t.Fatalf("good upload: %q %v", name, err)
	}
	for _, c := range []struct {
		in   NewFile
		size int64
		op   string
		want error
	}{
		{NewFile{Name: "anh.jpg"}, 1, "", ErrUnsupportedType},
		{NewFile{Name: "a.pdf", Lang: "fr"}, 1, "", ErrInvalid},
		{NewFile{Name: "a.pdf", Scope: "public"}, 1, "", ErrInvalid},
		{NewFile{Name: "a.pdf"}, MaxFileBytes + 1, "", ErrTooLarge},
		{NewFile{Name: "a.pdf"}, -1, "", ErrInvalid},
		{NewFile{Name: "a.pdf"}, 1, "bad op id", ErrInvalid},
	} {
		if _, err := CheckUpload(c.in, c.size, c.op); !errors.Is(err, c.want) {
			t.Errorf("%+v %d %q: %v, want %v", c.in, c.size, c.op, err, c.want)
		}
	}
}

func slogTo(w io.Writer) *slog.Logger {
	return slog.New(slog.NewTextHandler(w, &slog.HandlerOptions{Level: slog.LevelInfo}))
}

// syncWriter collects log lines written from the housekeeping goroutine.
type syncWriter struct{ ch chan string }

func (w syncWriter) Write(p []byte) (int, error) {
	select {
	case w.ch <- string(p):
	default:
	}
	return len(p), nil
}

func TestHousekeepingPurgesAndCollects(t *testing.T) {
	e := openFiles(t)
	me := Viewer{e.owner}
	ctx := context.Background()
	old := e.mustUpload(me, "Cũ.pdf", []byte("%PDF-1.7\ncũ"))
	if _, err := e.svc.TrashDocument(ctx, me, old.Document.ID, ""); err != nil {
		t.Fatal(err)
	}
	fresh := e.doc(e.owner, "Mới", "mới")
	if _, err := e.svc.TrashDocument(ctx, me, fresh.ID, ""); err != nil {
		t.Fatal(err)
	}
	key := e.keyOf(old.File.ID)
	// 31 days on: the first round purges the old document and deletes its
	// object; the fresh one stays.
	e.clock = e.clock.Add((TrashDays + 1) * day)
	e.exec(`UPDATE kb.documents SET deleted_at = $2 WHERE id = $1`, fresh.ID, e.clock)

	lines := make(chan string, 64)
	logger := slogTo(syncWriter{lines})
	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		e.svc.runHousekeeping(runCtx, logger, 5*time.Millisecond)
	}()
	// The round is stopped only once it logged the purge: the document is gone from the
	// table before PurgeExpired returns, and a stop in between would cut the log line.
	deadline := time.After(20 * time.Second)
	for purged := false; !purged; {
		select {
		case line := <-lines:
			purged = strings.Contains(line, "knowledge base purged")
		case <-deadline:
			cancel()
			<-done
			t.Fatal("the purge was not logged")
		}
	}
	cancel()
	<-done
	if e.count(`SELECT count(*) FROM kb.documents WHERE id = $1`, old.Document.ID) != 0 || e.objectExists(key) {
		t.Fatal("the old document or its object was not deleted")
	}
	if n := e.count(`SELECT count(*) FROM kb.documents WHERE id = $1`, fresh.ID); n != 1 {
		t.Fatal("a document trashed now was purged")
	}
}

func TestHousekeepingWhileClosed(t *testing.T) {
	e := withFiles(t, newFixture(t))
	e.to(StateLegacy)
	lines := make(chan string, 64)
	logger := slogTo(syncWriter{lines})
	var last time.Time
	// Closed is not a failure: the purge counts as done for the day, and
	// nothing is logged above debug.
	if last = e.svc.housekeep(context.Background(), logger, last); !last.Equal(e.clock) {
		t.Fatalf("purge time while closed: %v", last)
	}
	if got := e.svc.housekeep(context.Background(), logger, last); !got.Equal(last) {
		t.Fatalf("collect round changed the purge time: %v", got)
	}
	if len(lines) != 0 {
		t.Fatalf("logged while closed: %q", <-lines)
	}
}
