package hooks_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"app.local/server/internal/hooks"
	"app.local/server/internal/hooks/format"
)

func TestJevJudgeSendsOnlyTheAlertAndReadsItsPick(t *testing.T) {
	var got map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer k" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&got)
		_, _ = w.Write([]byte(`{"answers":{"level":{"type":"choice","choice":"watch","probabilities":{"watch":0.71,"minor":0.2,"urgent":0.09}}}}`))
	}))
	defer srv.Close()
	j := hooks.JevJudge{Key: "k", URL: srv.URL}
	level, sure, err := j.Level(context.Background(), format.AlertInfo{Name: "AppSlow", Severity: "warning", App: "scribe"})
	if err != nil || level != hooks.LevelWatch || sure != 0.71 {
		t.Fatalf("level %q %v %v", level, sure, err)
	}
	state, _ := json.Marshal(got["state"])
	if !strings.Contains(string(state), `"Name":"AppSlow"`) || got["model"] != "jev-latest" {
		t.Fatalf("request %v", got)
	}

	bad := hooks.JevJudge{Key: "wrong", URL: srv.URL}
	if _, _, err := bad.Level(context.Background(), format.AlertInfo{}); err == nil {
		t.Fatal("an HTTP error must fail")
	}
}
