package api_test

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"path/filepath"
	"slices"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/config"
	"app.local/server/internal/replyassist"
	"app.local/server/internal/replylock"
	"connectrpc.com/connect"
)

// seedReplyAssistant gives owner a profile of person with an open item, and
// a run with what it was handed.
func seedReplyAssistant(t *testing.T, e *env, owner, person, chatID int64) {
	t.Helper()
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO contact_profiles (owner_id, user_id, app, display_name, role, ai_summary) VALUES ($1, $2, 'telegram', 'Tên đặt', 'colleague', 'tóm tắt')`,
			[]any{owner, person}},
		{`INSERT INTO contact_open_items (owner_id, profile_user_id, chat_id, text, direction) VALUES ($1, $2, $3, 'việc', 'owner_owes')`,
			[]any{owner, person, chatID}},
		{`INSERT INTO reply_analysis_runs (id, owner_id, chat_id, machine_id, day, visible_from_seq, opus, deep, has_context)
			VALUES (77, $1, $2, 1, now(), 0, false, false, true)`, []any{owner, chatID}},
		{`INSERT INTO reply_run_contexts (run_id, owner_id, chat_id, expires_at) VALUES (77, $1, $2, now() + interval '15 minutes')`,
			[]any{owner, chatID}},
	} {
		if _, err := e.store.Pool().Exec(t.Context(), q.sql, q.args...); err != nil {
			t.Fatal(err)
		}
	}
}

// The export holds the user's profiles and items as they see them, not how
// the server keeps them apart nor what a run was handed.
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
		{`UPDATE contact_open_items SET name_marks = true, name_refs = $1, text = 'gửi ' || $2, visible_from_seq = 1, closed_at = now(),
			remind_batch = 1, remind_claimed_at = now(), remind_due_at = now()`, []any{[]int64{binh.userID}, mark}},
		// Text that only looks marked.
		{`INSERT INTO contact_open_items (owner_id, profile_user_id, chat_id, text, direction) VALUES ($1, $2, $3, $4, 'owner_owes')`,
			[]any{an.userID, binh.userID, chatID, mark}},
		{`INSERT INTO chat_reply_analyses (owner_id, chat_id, through_seq, deep, model, machine_id, result, duration_ms, name_marks)
			VALUES ($1, $2, 1, false, 'sonnet', 1, jsonb_build_object('intent', jsonb_build_object('need', $3::text),
				'drafts', jsonb_build_array(jsonb_build_object('text', $3::text))), 1, true)`, []any{an.userID, chatID, mark}},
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
	profiles, items, analyses := got["contact_profiles"], got["open_items"], got["chat_analyses"]
	if len(profiles) != 1 || profiles[0]["display_name"] != "Tên đặt" || profiles[0]["ai_summary"] != "Tên đặt chờ người chưa rõ" ||
		len(items) != 2 || items[0]["text"] != "gửi Tên đặt" || items[0]["closed_at"] == nil || items[1]["text"] != mark || len(analyses) != 1 {
		t.Fatalf("reply_assistant.json: %s", files["reply_assistant.json"])
	}
	if result, _ := json.Marshal(analyses[0]["result"]); string(result) != `{"drafts":[{"text":"`+mark+`"}],"intent":{"need":"Tên đặt"}}` {
		t.Errorf("the analysis is %s", result)
	}
	for _, row := range slices.Concat(profiles, items, analyses) {
		for _, column := range []string{"owner_id", "revision", "incarnation", "ai_name_marks", "ai_name_refs", "name_marks", "name_refs",
			"visible_from_seq", "remind_batch", "remind_claimed_at", "remind_due_at"} {
			if _, ok := row[column]; ok {
				t.Errorf("the export has %s", column)
			}
		}
	}
	parts := []string{"chat_ai_settings", "chat_analyses", "contact_profiles", "draft_outcomes", "open_items", "role_suggestions"}
	for part := range got {
		if !slices.Contains(parts, part) {
			t.Errorf("the export has %s", part)
		}
	}
}

// Erasing an account waits for a result being stored with the owner's lock
// alone, then removes everything, what their runs were handed included.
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
	// What storing a result takes next is free.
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
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM contact_profiles) + (SELECT count(*) FROM contact_open_items)
		+ (SELECT count(*) FROM reply_analysis_runs) + (SELECT count(*) FROM reply_run_contexts)`).Scan(&left); err != nil || left != 0 {
		t.Fatalf("%d rows left, %v", left, err)
	}
}

// Erasing an account while one of its results is being stored: both finish
// and nothing is left.
func TestErasingWhileAResultIsStored(t *testing.T) {
	e := newEnv(t)
	an, binh := e.member(t, "annguyen"), e.member(t, "binhtran")
	chatID := privateChat(t, an, binh)
	ctx, pool := t.Context(), e.store.Pool()
	if _, err := an.messages.SendMessage(ctx, connect.NewRequest(&appv1.SendMessageRequest{ChatId: chatID, Text: "xin chào", RandomId: 1})); err != nil {
		t.Fatal(err)
	}
	for _, sql := range []string{
		`WITH a AS (INSERT INTO external_accounts (owner_id, source, external_ref, secret) VALUES ($1, 'telegram', 'tg', '\x00') RETURNING id)
			INSERT INTO external_chats (account_id, external_chat_id, chat_id) SELECT id, 'c', $3 FROM a WHERE $2::bigint > 0`,
		`INSERT INTO contact_profiles (owner_id, user_id, app, role) SELECT $1, $2, 'telegram', 'colleague' WHERE $3::bigint > 0`,
	} {
		if _, err := pool.Exec(ctx, sql, an.userID, binh.userID, chatID); err != nil {
			t.Fatal(err)
		}
	}
	replies, err := replyassist.New(pool, "primary", e.app.Chat, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	b, err := replies.BeginChatAnalysis(ctx, an.userID, replyassist.Begin{MachineID: 1, ChatID: chatID})
	if err != nil {
		t.Fatal(err)
	}
	pin, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = pin.Rollback(ctx) }()
	if _, err := pin.Exec(ctx, `SELECT 1 FROM contact_profiles FOR UPDATE`); err != nil {
		t.Fatal(err)
	}
	waitBlocked := func(n int) {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
			var got int
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
				WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`).Scan(&got); err != nil {
				t.Fatal(err)
			}
			if got >= n {
				return
			}
		}
		t.Fatalf("not %d sessions waiting", n)
	}
	stored, erased := make(chan error, 1), make(chan error, 1)
	go func() {
		_, err := replies.PutChatAnalysis(ctx, an.userID, replyassist.PutResult{MachineID: 1, Request: &appv1.PutChatAnalysisRequest{
			RunId: b.GetRunId(), ChatId: chatID, ThroughSeq: b.GetThroughSeq(), Model: "sonnet", ResultJson: `{}`,
			ProfileUpdates: []*appv1.ContactAIUpdate{{UserId: binh.userID, AiSummary: "AI"}},
			OpenItems: []*appv1.FoundOpenItem{{UserId: binh.userID, Text: "việc",
				Direction: appv1.OpenItemDirection_OPEN_ITEM_DIRECTION_OWNER_OWES}},
		}})
		stored <- err
	}()
	waitBlocked(1)
	go func() { erased <- e.app.Privacy.Erase(ctx, an.userID) }()
	waitBlocked(2)
	if err := pin.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-stored; err != nil {
		t.Fatalf("the result: %v", err)
	}
	if err := <-erased; err != nil {
		t.Fatalf("the erasure: %v", err)
	}
	var left int
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM contact_profiles) + (SELECT count(*) FROM contact_open_items)
		+ (SELECT count(*) FROM chat_reply_analyses) + (SELECT count(*) FROM reply_run_contexts)`).Scan(&left); err != nil || left != 0 {
		t.Fatalf("%d rows left, %v", left, err)
	}
}
