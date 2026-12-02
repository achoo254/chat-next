package api

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// Requests for the share and media hosts reach only their handlers, however
// the host is spelled; forwarded headers never pick a handler.
func TestByHost(t *testing.T) {
	named := func(name string) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(name)) })
	}
	h := byHost(named("app"), hostRoute{"media.example", named("media")}, hostRoute{"kb.example", named("share")})
	for host, want := range map[string]string{
		"kb.example":     "share",
		"KB.example":     "share",
		"kb.example:443": "share",
		"kb.example.":    "share",
		"media.example":  "media",
		"chat.example":   "app",
		"kb.example:444": "app",
		"xkb.example":    "app",
	} {
		r := httptest.NewRequest(http.MethodGet, "/rpc/x", nil)
		r.Host = host
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Body.String() != want {
			t.Errorf("%s: %s, want %s", host, w.Body.String(), want)
		}
	}
	r := httptest.NewRequest(http.MethodGet, "/rpc/x", nil)
	r.Host = "chat.example"
	r.Header.Set("X-Forwarded-Host", "kb.example")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Body.String() != "app" {
		t.Fatal("X-Forwarded-Host picked a handler")
	}
}
