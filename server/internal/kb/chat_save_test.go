package kb

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"

	"app.local/server/internal/media"
)

var nextChatID atomic.Int64

// chat creates a group of creator, who is its first member.
func (e *fileEnv) chat(creator int64) int64 {
	e.t.Helper()
	id := 1000 + nextChatID.Add(1)
	e.exec(`INSERT INTO chats (id, tenant_id, type, creator_id) VALUES ($1, $2, 'group', $3)`, id, tenant, creator)
	e.member(id, creator)
	return id
}

func (e *fileEnv) member(chatID, userID int64) {
	e.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2)`, chatID, userID)
}

// message writes message seq of chatID from from.
func (e *fileEnv) message(chatID, seq, from int64, text string) {
	e.exec(`INSERT INTO messages (chat_id, seq, id, from_id, text) VALUES ($1, $2, $3, $4, $5)`, chatID, seq, chatID*1000+seq, from, text)
}

// chatFile stores a chat media file of owner and returns its object key.
func (e *fileEnv) chatFile(owner int64, name string, data []byte) string {
	e.t.Helper()
	key := "f/" + newUUID()
	if err := e.fs.Put(context.Background(), key, data, ""); err != nil {
		e.t.Fatal(err)
	}
	pub := strings.ReplaceAll(newUUID(), "-", "")[:22]
	e.exec(`INSERT INTO files (public_id, tenant_id, owner_id, kind, mime_type, size, file_name, file_hash, source_hash, object_key)
		VALUES ($1, $2, $3, 'document', 'application/octet-stream', $4, $5, $6, $6, $7)`,
		pub, tenant, owner, len(data), name, hexSHA(data), key)
	return key
}

// attach makes the chat file key the media of message (chatID, seq).
func (e *fileEnv) attach(chatID, seq int64, key string) {
	e.exec(`INSERT INTO message_files (chat_id, seq, file_id, role) SELECT $1, $2, id, 'media' FROM files WHERE object_key = $3`, chatID, seq, key)
}

func TestSaveFromMessage(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	c := e.chat(e.other)
	e.member(c, e.owner)
	e.message(c, 1, e.other, "Quy trình đổi mật khẩu\n\n1. Mở trang\n2. Bấm đổi")
	pdf := []byte("%PDF-1.7\nnội dung tệp")
	chatKey := e.chatFile(e.other, "Hướng dẫn.pdf", pdf)
	e.message(c, 2, e.other, "tệp đây")
	e.attach(c, 2, chatKey)

	note, err := e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 1}, "")
	if err != nil || note.File != nil || note.Document.Kind != "note" || note.Document.Title != "Quy trình đổi mật khẩu" {
		t.Fatalf("save text: %+v %v", note, err)
	}
	content, err := e.svc.GetDocument(ctx, me, note.Document.ID)
	if err != nil || content.Markdown != "Quy trình đổi mật khẩu\n\n1. Mở trang\n2. Bấm đổi" {
		t.Fatalf("saved text: %+v %v", content, err)
	}
	saved, err := e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 2, File: true}, "op-save")
	if err != nil || saved.File == nil || saved.Document.Kind != "office" || saved.File.SHA256 != hexSHA(pdf) || saved.File.Name != "Hướng dẫn.pdf" {
		t.Fatalf("save file: %+v %v", saved, err)
	}
	if key := e.keyOf(saved.File.ID); key == chatKey || !e.objectExists(key) {
		t.Fatalf("the copy is not an object of its own: %s", key)
	}
	again, err := e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 2, File: true}, "op-save")
	if err != nil || again.File == nil || again.File.ID != saved.File.ID {
		t.Fatalf("replay: %+v %v", again, err)
	}
	if n := e.count(`SELECT count(*) FROM kb.chat_sources WHERE user_id = $1 AND chat_id = $2`, e.owner, c); n != 2 {
		t.Fatalf("sources: %d", n)
	}
	// Saved again without the replay: shown as a duplicate.
	_, err = e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 2, File: true}, "")
	isErr(t, err, ErrDuplicate, "same file again")

	// Refused: an outsider, a message without a stored file, a kind the
	// knowledge base does not take, a message that does not exist.
	_, err = e.svc.SaveFromMessage(ctx, Viewer{e.operator}, SaveMessage{ChatID: c, Seq: 1}, "")
	isErr(t, err, ErrNotFound, "outsider")
	_, err = e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 1, File: true}, "")
	isErr(t, err, ErrNoFile, "no file")
	// A file another app kept: the bridge imported a label, no file.
	e.message(c, 3, e.other, "[Tệp: bao-cao.pdf]")
	_, err = e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 3, File: true}, "")
	isErr(t, err, ErrNoFile, "file left in the other app")
	photo := e.chatFile(e.other, "anh.jpg", []byte("\xff\xd8\xff\xe0 jpeg"))
	e.message(c, 4, e.other, "")
	e.attach(c, 4, photo)
	_, err = e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 4, File: true}, "")
	isErr(t, err, ErrUnsupportedType, "photo")
	_, err = e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 4}, "")
	isErr(t, err, ErrInvalid, "no text")
	_, err = e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 99}, "")
	isErr(t, err, ErrNotFound, "no such message")
	_, err = e.svc.SaveFromMessage(ctx, Guest, SaveMessage{ChatID: c, Seq: 1}, "")
	isErr(t, err, ErrForbidden, "guest")
	// Hidden for the saver: as if it did not exist.
	e.exec(`INSERT INTO user_hidden_messages (user_id, chat_id, seq) VALUES ($1, $2, 1)`, e.owner, c)
	_, err = e.svc.SaveFromMessage(ctx, me, SaveMessage{ChatID: c, Seq: 1}, "")
	isErr(t, err, ErrNotFound, "hidden for me")

	// The message is deleted for everyone and the saver leaves: the saved
	// copies stay, and the chat's collection of its file leaves them too.
	e.exec(`UPDATE messages SET deleted_at = now(), text = '' WHERE chat_id = $1 AND seq IN (1, 2)`, c)
	e.exec(`DELETE FROM message_files WHERE chat_id = $1 AND seq = 2`, c)
	e.exec(`UPDATE chat_members SET left_at = now() WHERE chat_id = $1 AND user_id = $2`, c, e.owner)
	e.exec(`UPDATE files SET created_at = now() - interval '3 days'`)
	if n, err := e.newMedia().CollectFiles(ctx); err != nil || n < 1 || e.objectExists(chatKey) {
		t.Fatalf("chat collect: %d %v", n, err)
	}
	got, err := e.readFile(me, saved.File.ID)
	if err != nil || string(got) != string(pdf) {
		t.Fatalf("saved file after the message went: %v", err)
	}
	if content, err := e.svc.GetDocument(ctx, me, note.Document.ID); err != nil || content.Markdown == "" {
		t.Fatalf("saved text after the message went: %v", err)
	}
	if n := e.count(`SELECT count(*) FROM kb.chat_sources WHERE chat_id = $1`, c); n != 2 {
		t.Fatalf("sources after leaving: %d", n)
	}
}

// A former member saves nothing, not even what they could still see.
func TestSaveFromMessageAfterLeaving(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	c := e.chat(e.other)
	e.member(c, e.owner)
	e.message(c, 1, e.other, "trước khi rời")
	key := e.chatFile(e.other, "a.md", []byte("# tệp"))
	e.message(c, 2, e.other, "")
	e.attach(c, 2, key)
	e.exec(`UPDATE chat_members SET left_at = now() WHERE chat_id = $1 AND user_id = $2`, c, e.owner)
	for _, in := range []SaveMessage{{ChatID: c, Seq: 1}, {ChatID: c, Seq: 2, File: true}} {
		_, err := e.svc.SaveFromMessage(ctx, Viewer{e.owner}, in, "")
		isErr(t, err, ErrNotFound, "former member")
	}
	// History before joining is not theirs either.
	e.exec(`UPDATE chat_members SET left_at = NULL, visible_from_seq = 2 WHERE chat_id = $1 AND user_id = $2`, c, e.owner)
	_, err := e.svc.SaveFromMessage(ctx, Viewer{e.owner}, SaveMessage{ChatID: c, Seq: 1}, "")
	isErr(t, err, ErrNotFound, "before joining")
	// A deleted chat saves nothing.
	e.exec(`UPDATE chats SET deleted_at = now() WHERE id = $1`, c)
	_, err = e.svc.SaveFromMessage(ctx, Viewer{e.owner}, SaveMessage{ChatID: c, Seq: 2, File: true}, "")
	isErr(t, err, ErrNotFound, "deleted chat")
	if e.count(`SELECT count(*) FROM kb.documents`) != 0 || e.count(`SELECT count(*) FROM kb.files`) != 0 || e.kbObjects() != 0 || e.tempLeft() != 0 {
		t.Fatal("a refused save left something")
	}
}

// Leaving while the copy is written: the membership is checked again where
// the copy commits, and nothing is left.
func TestSaveFromMessageLeftDuringCopy(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	c := e.chat(e.other)
	e.member(c, e.owner)
	key := e.chatFile(e.other, "a.md", []byte("# tệp"))
	e.message(c, 1, e.other, "")
	e.attach(c, 1, key)
	inner := e.objects.Objects
	e.objects.Objects = leaveOnComplete{Objects: inner, leave: func() {
		e.exec(`UPDATE chat_members SET left_at = now() WHERE chat_id = $1 AND user_id = $2`, c, e.owner)
	}}
	_, err := e.svc.SaveFromMessage(ctx, Viewer{e.owner}, SaveMessage{ChatID: c, Seq: 1, File: true}, "")
	isErr(t, err, ErrNotFound, "left during the copy")
	e.objects.Objects = inner
	if e.count(`SELECT count(*) FROM kb.documents`) != 0 || e.count(`SELECT count(*) FROM kb.files`) != 0 || e.kbObjects() != 0 {
		t.Fatalf("left: docs=%d files=%d objects=%d", e.count(`SELECT count(*) FROM kb.documents`), e.count(`SELECT count(*) FROM kb.files`), e.kbObjects())
	}
}

// leaveOnComplete runs leave just before an object write completes.
type leaveOnComplete struct {
	media.Objects
	leave func()
}

func (o leaveOnComplete) CompleteMultipart(ctx context.Context, key, uploadID string, parts []media.Part) error {
	o.leave()
	return o.Objects.CompleteMultipart(ctx, key, uploadID, parts)
}
