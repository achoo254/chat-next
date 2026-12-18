package engine_test

import (
	"context"
	"errors"
	"image/color"
	"strings"
	"testing"
	"time"

	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/engine"
)

// ageFiles makes every stored file older than the days Chat keeps a copied one.
func (e *env) ageFiles() {
	e.t.Helper()
	if _, err := e.st.Pool().Exec(context.Background(), `UPDATE files SET created_at = now() - interval '8 days'`); err != nil {
		e.t.Fatal(err)
	}
}

// withFile counts the live messages of the chat that carry a file.
func (e *env) withFile(chatID int64) int {
	e.t.Helper()
	var n int
	if err := e.st.Pool().QueryRow(context.Background(),
		`SELECT count(*) FROM messages WHERE chat_id = $1 AND deleted_at IS NULL AND media_kind <> 0`, chatID).Scan(&n); err != nil {
		e.t.Fatal(err)
	}
	return n
}

// importPhotoAndDocument syncs a photo with a bold caption and a named document, both copied.
func importPhotoAndDocument(e *env) int64 {
	e.t.Helper()
	conv := e.group("g1")
	photo := e.msg("1", lan, "xem này", 0)
	photo.Media = []bridge.Media{{Kind: "photo", Ref: "g1/1"}}
	photo.Entities = []bridge.Entity{{Kind: "bold", Offset: 0, Length: 3}}
	doc := e.msg("2", lan, "", 1)
	doc.Media = []bridge.Media{{Kind: "document", Ref: "g1/2", Name: "a.pdf", MimeType: "application/pdf"}}
	e.fake.AddHistory("g1", photo, doc)
	chatID := e.enable(conv, 100)
	e.eventually(func() bool { return e.withFile(chatID) == 2 }, func() string { return "the files were never copied: " + strings.Join(e.texts(chatID), "|") })
	e.eventually(func() bool { return e.backfillDone(chatID) }, func() string { return "backfill never finished" })
	return chatID
}

func telegramPhotoAndDocument(t *testing.T, e *env) *telegramFiles {
	return &telegramFiles{Fake: e.fake, files: map[string]typedFile{
		"g1/1": {mime: "image/jpeg", data: jpegOf(t, color.RGBA{B: 200, A: 255})},
		"g1/2": {mime: "application/pdf", data: []byte("%PDF-1.4 hợp đồng")},
	}}
}

// A Telegram file kept past the retention leaves its message with the label the
// bridge uses for a file it did not copy, caption and formatting kept, not marked
// edited; the collector then deletes the file, the next start does not fetch it
// again by itself, and the owner gets it back by asking.
func TestATelegramFilePastTheRetentionKeepsItsLabelUntilTheOwnerAsksForIt(t *testing.T) {
	e := newEnvWithMedia(t, true)
	ctx := context.Background()
	e.adapter = telegramPhotoAndDocument(t, e)
	chatID := importPhotoAndDocument(e)
	e.stop()

	// Nothing is dropped before the retention is over.
	if n, err := e.engine().ExpireFiles(ctx); err != nil || n != 0 {
		t.Fatalf("expired %d fresh files, %v", n, err)
	}
	e.ageFiles()
	var dropped []int64
	if err := e.st.Pool().QueryRow(ctx, `SELECT array_agg(file_id) FROM message_files WHERE chat_id = $1`, chatID).Scan(&dropped); err != nil || len(dropped) != 2 {
		t.Fatalf("files of the chat = %v, %v", dropped, err)
	}
	n, err := e.engine().ExpireFiles(ctx)
	if err != nil || n != 2 {
		t.Fatalf("expired %d messages, %v; want 2", n, err)
	}
	if got, want := strings.Join(e.texts(chatID), "|"), "[Ảnh]\nxem này|[Tệp: a.pdf]"; got != want {
		t.Fatalf("texts = %q, want %q", got, want)
	}
	if e.withFile(chatID) != 0 {
		t.Fatal("a message still carries its file")
	}
	photoSeq := e.seqOf(chatID, "1")
	photo := e.contentOf(chatID, "1")
	if !photo.GetFileRestorable() || photo.GetMedia() != nil {
		t.Fatalf("content = %v, want no file and file_restorable", photo)
	}
	if ents := photo.GetEntities(); len(ents) != 1 || ents[0].GetOffset() != 6 || ents[0].GetLength() != 3 {
		t.Fatalf("entities = %v, want the bold span moved after the label", ents)
	}
	var edited, refs int
	if err := e.st.Pool().QueryRow(ctx, `SELECT count(*) FILTER (WHERE edit_date IS NOT NULL) FROM messages WHERE chat_id = $1`, chatID).Scan(&edited); err != nil || edited != 0 {
		t.Fatalf("%d messages marked edited, %v", edited, err)
	}
	if err := e.st.Pool().QueryRow(ctx, `SELECT count(*) FROM message_files WHERE chat_id = $1`, chatID).Scan(&refs); err != nil || refs != 0 {
		t.Fatalf("%d file references left, %v", refs, err)
	}
	// Running again changes nothing.
	if n, err := e.engine().ExpireFiles(ctx); err != nil || n != 0 {
		t.Fatalf("a second run expired %d, %v", n, err)
	}
	if _, err := e.media.CollectFiles(ctx); err != nil {
		t.Fatal(err)
	}
	var left int
	if err := e.st.Pool().QueryRow(ctx, `SELECT count(*) FROM files WHERE id = ANY($1)`, dropped).Scan(&left); err != nil || left != 0 {
		t.Fatalf("%d dropped files not collected, %v", left, err)
	}

	// A start looks for labels to give their file, and skips these.
	eng := e.start()
	time.Sleep(500 * time.Millisecond)
	if e.withFile(chatID) != 0 {
		t.Fatal("the automatic restore fetched a file dropped for its age")
	}

	// Only the owner of the account may ask.
	if err := eng.RestoreFile(ctx, e.owner+1000, chatID, photoSeq); !errors.Is(err, engine.ErrNotFound) {
		t.Fatalf("someone else asked: %v, want ErrNotFound", err)
	}
	if err := eng.RestoreFile(ctx, e.owner, chatID, photoSeq); err != nil {
		t.Fatal(err)
	}
	e.eventually(func() bool { return e.withFile(chatID) == 1 }, func() string { return "the photo never came back: " + strings.Join(e.texts(chatID), "|") })
	if got, want := strings.Join(e.texts(chatID), "|"), "xem này|[Tệp: a.pdf]"; got != want {
		t.Fatalf("texts = %q, want %q", got, want)
	}
	back := e.contentOf(chatID, "1")
	if back.GetFileRestorable() || back.GetMedia() == nil {
		t.Fatalf("restored content = %v", back)
	}
	if ents := back.GetEntities(); len(ents) != 1 || ents[0].GetOffset() != 0 {
		t.Fatalf("entities = %v, want the bold span back at offset 0", ents)
	}
	var marks int
	var fresh bool
	if err := e.st.Pool().QueryRow(ctx, `SELECT count(*) FROM external_expired_files WHERE chat_id = $1`, chatID).Scan(&marks); err != nil || marks != 1 {
		t.Fatalf("%d dropped files recorded, %v; want the document's only", marks, err)
	}
	if err := e.st.Pool().QueryRow(ctx, `
		SELECT f.created_at > now() - interval '1 minute' FROM message_files mf JOIN files f ON f.id = mf.file_id
		WHERE mf.chat_id = $1 AND mf.seq = $2`, chatID, photoSeq).Scan(&fresh); err != nil || !fresh {
		t.Fatalf("the restored file's days do not start again: %v, %v", fresh, err)
	}
	// Kept another full retention.
	if n, err := eng.ExpireFiles(ctx); err != nil || n != 0 {
		t.Fatalf("the restored file expired again at once: %d, %v", n, err)
	}
}

// zaloFiles serves files like Telegram, under another app's name.
type zaloFiles struct{ *telegramFiles }

func (a *zaloFiles) Name() string { return "zalo" }

// A Zalo file past the retention keeps its label for good: Chat keeps nothing to
// fetch it with, so the message offers no restore and asking is refused.
func TestAZaloFilePastTheRetentionCannotBeFetchedAgain(t *testing.T) {
	e := newEnvWithMedia(t, true)
	ctx := context.Background()
	e.adapter = &zaloFiles{telegramPhotoAndDocument(t, e)}
	chatID := importPhotoAndDocument(e)
	e.stop()
	e.ageFiles()
	eng := e.engine()
	if n, err := eng.ExpireFiles(ctx); err != nil || n != 2 {
		t.Fatalf("expired %d messages, %v; want 2", n, err)
	}
	seq := e.seqOf(chatID, "2")
	if e.contentOf(chatID, "2").GetFileRestorable() {
		t.Fatal("a Zalo message offers a restore")
	}
	if err := eng.RestoreFile(ctx, e.owner, chatID, seq); !errors.Is(err, engine.ErrFeatureUnsupported) {
		t.Fatalf("asking for a Zalo file: %v, want ErrFeatureUnsupported", err)
	}

	// A message deleted since keeps no record of its dropped file.
	if _, err := e.st.Pool().Exec(ctx, `UPDATE messages SET deleted_at = now() WHERE chat_id = $1 AND seq = $2`, chatID, seq); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.ExpireFiles(ctx); err != nil {
		t.Fatal(err)
	}
	var marks int
	if err := e.st.Pool().QueryRow(ctx, `SELECT count(*) FROM external_expired_files WHERE chat_id = $1`, chatID).Scan(&marks); err != nil || marks != 1 {
		t.Fatalf("%d dropped files recorded, %v; want the photo's only", marks, err)
	}
}

// A file is dropped only when every use of it is a message copied from the other
// app: one that is also the owner's profile photo, and one a message sent from Chat
// carries, stay.
func TestAFileUsedOutsideTheSyncedMessagesStays(t *testing.T) {
	e := newEnvWithMedia(t, true)
	ctx := context.Background()
	e.adapter = telegramPhotoAndDocument(t, e)
	chatID := importPhotoAndDocument(e)
	e.stop()
	e.ageFiles()
	photoSeq := e.seqOf(chatID, "1")
	if _, err := e.st.Pool().Exec(ctx, `
		UPDATE users SET photo_file_id = (SELECT file_id FROM message_files WHERE chat_id = $1 AND seq = $2) WHERE id = $3`,
		chatID, photoSeq, e.owner); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.Pool().Exec(ctx, `
		INSERT INTO external_outbox (account_id, external_chat_id, chat_id, seq, op, status)
		SELECT $1, 'g1', $2, seq, 'send', 'sent' FROM messages WHERE chat_id = $2 AND seq <> $3 AND media_kind <> 0`,
		e.account, chatID, photoSeq); err != nil {
		t.Fatal(err)
	}
	if n, err := e.engine().ExpireFiles(ctx); err != nil || n != 0 {
		t.Fatalf("expired %d messages, %v; want none", n, err)
	}
	if e.withFile(chatID) != 2 {
		t.Fatalf("texts = %v", e.texts(chatID))
	}
}
