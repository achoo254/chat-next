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

// A production app answers only for its own host: any other Host gets 421,
// whatever the path or the forwarded headers say, except /healthz.
func TestOnlyHost(t *testing.T) {
	app := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("app")) })
	h := byHost(onlyHost(app, "chat.example"), hostRoute{"kb.example", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("share"))
	})})
	for _, c := range []struct {
		method, host, path string
		code               int
		body               string
	}{
		{http.MethodPost, "chat.example", "/rpc/x", 200, "app"},
		{http.MethodGet, "CHAT.example:443", "/", 200, "app"},
		{http.MethodGet, "chat.example.", "/", 200, "app"},
		{http.MethodGet, "kb.example", "/d/x", 200, "share"},
		{http.MethodGet, "evil.example", "/", 421, ""},
		{http.MethodPost, "evil.example", "/rpc/x", 421, ""},
		{http.MethodGet, "127.0.0.1:7000", "/rpc/x", 421, ""},
		{http.MethodGet, "chat.example:8443", "/", 421, ""},
		{http.MethodGet, "evil.example", "/healthz", 200, "app"},
		{http.MethodHead, "127.0.0.1:7000", "/healthz", 200, ""},
		{http.MethodPost, "evil.example", "/healthz", 421, ""},
		{http.MethodGet, "evil.example", "/healthz/x", 421, ""},
	} {
		r := httptest.NewRequest(c.method, c.path, nil)
		r.Host = c.host
		r.Header.Set("X-Forwarded-Host", "chat.example")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != c.code || (c.body != "" && w.Body.String() != c.body) {
			t.Errorf("%s %s%s: %d %q, want %d %q", c.method, c.host, c.path, w.Code, w.Body.String(), c.code, c.body)
		}
		if c.code == 421 && (w.Header().Get("Set-Cookie") != "" || w.Body.String() == "app") {
			t.Errorf("%s%s: a misdirected request reached the app", c.host, c.path)
		}
	}
}
