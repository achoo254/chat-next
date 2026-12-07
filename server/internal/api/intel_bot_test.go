package api_test

import (
	"context"
	"testing"
)

// With the knowledge base on, the app starts the «Tình báo» bot beside the
// assistant: two system bots, one per role. Without it only the assistant.
func TestIntelBotStartsWithTheKnowledgeBase(t *testing.T) {
	roles := func(t *testing.T, e *env) map[string]string {
		t.Helper()
		rows, err := e.store.Pool().Query(context.Background(), `
			SELECT b.system_role, u.username FROM bots b JOIN users u ON u.id = b.user_id WHERE b.is_system`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		out := map[string]string{}
		for rows.Next() {
			var role, username string
			if err := rows.Scan(&role, &username); err != nil {
				t.Fatal(err)
			}
			out[role] = username
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return out
	}
	ke := newKBEnv(t, kbToChat...)
	if got := roles(t, ke.env); len(got) != 2 || got["assistant"] != "tro_ly_bot" || got["intel"] != "tinh_bao_bot" {
		t.Fatalf("system bots with the knowledge base = %v", got)
	}
	plain := newEnv(t)
	if got := roles(t, plain); len(got) != 1 || got["assistant"] != "tro_ly_bot" {
		t.Fatalf("system bots without the knowledge base = %v", got)
	}
}
