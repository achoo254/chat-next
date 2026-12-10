package api_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"slices"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/config"
	"app.local/server/internal/replylock"
	"connectrpc.com/connect"
)

// seedReplyAssistant gives owner a profile of person and instructions for
// the chat.
func seedReplyAssistant(t *testing.T, e *env, owner, person, chatID int64) {
	t.Helper()
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO contact_profiles (owner_id, user_id, app, display_name, role, ai_summary) VALUES ($1, $2, 'telegram', 'Tên đặt', 'colleague', 'tóm tắt')`,
			[]any{owner, person}},
		{`INSERT INTO chat_ai_settings (owner_id, chat_id, instructions) VALUES ($1, $2, 'trả lời ngắn')`, []any{owner, chatID}},
	} {
		if _, err := e.store.Pool().Exec(t.Context(), q.sql, q.args...); err != nil {
			t.Fatal(err)
		}
	}
}

// The export holds the user's profiles as they see them, not how the server
// keeps them apart, and the instructions of their chats.
func TestReplyAssistantExport(t *testing.T) {
	e := newMediaEnv(t, config.StorageFilesystem, func(m *config.Media) { m.ExportDir = filepath.Join(m.Root, "exports") })
	an, binh := e.member(t, "annguyen"), e.member(t, "binhtran")
	chatID := privateChat(t, an, binh)
	seedReplyAssistant(t, e.env, an.userID, binh.userID, chatID)
	stranger := e.member(t, "nguoila")
	mark := fmt.Sprintf("{{u:%d}}", binh.userID)
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{`UPDATE contact_profiles SET ai_name_marks = true, ai_name_refs = $1, ai_summary = $2`,
			[]any{[]int64{binh.userID}, fmt.Sprintf("%s chờ {{u:%d}}", mark, stranger.userID)}},
		// Text that only looks marked.
		{`UPDATE chat_ai_settings SET instructions = $1`, []any{mark}},
	} {
		if _, err := e.store.Pool().Exec(t.Context(), q.sql, q.args...); err != nil {
			t.Fatal(err)
		}
	}
	p := an.privacy(e.env)
	if _, err := p.RequestDataExport(t.Context(), connect.NewRequest(&appv1.RequestDataExportRequest{})); err != nil {
		t.Fatal(err)
	}
	link, err := p.GetDataExportUrl(t.Context(), connect.NewRequest(&appv1.GetDataExportUrlRequest{ExportId: waitExport(t, p).GetId()}))
	if err != nil {
		t.Fatal(err)
	}
	files := unzip(t, []byte(readBody(t, e.fetch(t, http.MethodGet, link.Msg.GetUrl(), nil, nil))))
	var got map[string][]map[string]any
	if err := json.Unmarshal(files["reply_assistant.json"], &got); err != nil {
		t.Fatalf("%s: %v", files["reply_assistant.json"], err)
	}
	profiles, settings := got["contact_profiles"], got["chat_ai_settings"]
	if len(profiles) != 1 || profiles[0]["display_name"] != "Tên đặt" || profiles[0]["ai_summary"] != "Tên đặt chờ người chưa rõ" ||
		len(settings) != 1 || settings[0]["instructions"] != mark {
		t.Fatalf("reply_assistant.json: %s", files["reply_assistant.json"])
	}
	for _, row := range slices.Concat(profiles, settings) {
		for _, column := range []string{"owner_id", "revision", "incarnation", "ai_name_marks", "ai_name_refs"} {
			if _, ok := row[column]; ok {
				t.Errorf("the export has %s", column)
			}
		}
	}
	parts := []string{"chat_ai_settings", "contact_profiles"}
	for part := range got {
		if !slices.Contains(parts, part) {
			t.Errorf("the export has %s", part)
		}
	}
}

// Erasing an account waits for a profile change holding the owner's lock
// alone, then removes the profiles and the chats' instructions.
func TestErasingWaitsForTheReplyAssistant(t *testing.T) {
	e := newEnv(t)
	an, binh := e.member(t, "annguyen"), e.member(t, "binhtran")
	seedReplyAssistant(t, e, an.userID, binh.userID, privateChat(t, an, binh))
	ctx, pool := t.Context(), e.store.Pool()
	storing, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = storing.Rollback(ctx) }()
	if err := replylock.Owner(ctx, storing, an.userID); err != nil {
		t.Fatal(err)
	}
	erased := make(chan error, 1)
	go func() { erased <- e.app.Privacy.Erase(ctx, an.userID) }()
	waiting := false
	for deadline := time.Now().Add(10 * time.Second); !waiting && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
			WHERE a.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted)`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
	}
	if !waiting {
		t.Fatal("erasing did not wait for the owner's lock")
	}
	// What the change takes next is free.
	for _, sql := range []string{
		`SELECT 1 FROM contact_profiles WHERE owner_id = $1 FOR UPDATE NOWAIT`,
		`SELECT 1 FROM users WHERE id = $1 FOR KEY SHARE NOWAIT`,
	} {
		if _, err := storing.Exec(ctx, sql, an.userID); err != nil {
			t.Fatalf("a row is held while waiting: %v", err)
		}
	}
	if err := storing.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-erased; err != nil {
		t.Fatal(err)
	}
	var left int
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM contact_profiles) + (SELECT count(*) FROM chat_ai_settings)`).Scan(&left); err != nil || left != 0 {
		t.Fatalf("%d rows left, %v", left, err)
	}
}
