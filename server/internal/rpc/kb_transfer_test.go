package rpc

import (
	"bytes"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"app.local/server/internal/kb"
	"connectrpc.com/connect"
)

func testTransfers(t *testing.T, key, previous []byte) *KBTransfers {
	t.Helper()
	// The token checks run before the service is used.
	tr, err := NewKBTransfers(&kb.Service{}, "primary", "https://media.test", key, previous, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	return tr
}

func TestKBTransferTokens(t *testing.T) {
	now := time.Date(2026, 12, 1, 7, 0, 0, 0, time.UTC)
	key, old := bytes.Repeat([]byte{1}, 32), bytes.Repeat([]byte{2}, 32)
	tr := testTransfers(t, key, old)
	tr.now = func() time.Time { return now }
	g := kbGrant{Kind: kbGrantDownload, Tenant: "primary", Viewer: 7, Expires: now.Add(time.Minute).Unix(), File: "f"}
	token := tr.sign(g)
	if got, err := tr.open(token, kbGrantDownload); err != nil || got != g {
		t.Fatalf("open: %+v %v", got, err)
	}
	// Signed under the previous session key: still opens after a rotation.
	before := testTransfers(t, old, nil)
	if _, err := tr.open(before.sign(g), kbGrantDownload); err != nil {
		t.Fatalf("token of the previous key: %v", err)
	}
	other := g
	other.Tenant = "other"
	notMe := g
	notMe.Viewer = 0
	for name, c := range map[string]struct {
		token, kind string
		want        error
	}{
		"another kind":   {token, kbGrantUpload, errKBBadToken},
		"tampered":       {token[:len(token)-2] + "AA", kbGrantDownload, errKBBadToken},
		"another tenant": {tr.sign(other), kbGrantDownload, errKBBadToken},
		"no viewer":      {tr.sign(notMe), kbGrantDownload, errKBBadToken},
		"unknown key":    {testTransfers(t, bytes.Repeat([]byte{3}, 32), nil).sign(g), kbGrantDownload, errKBBadToken},
		"too long":       {strings.Repeat("A", kbTokenMax+1), kbGrantDownload, errKBBadToken},
		"not base64":     {"!!!", kbGrantDownload, errKBBadToken},
	} {
		if _, err := tr.open(c.token, c.kind); !errors.Is(err, c.want) {
			t.Errorf("%s: %v, want %v", name, err, c.want)
		}
	}
	// At its expiry the token stops.
	now = now.Add(time.Minute)
	if _, err := tr.open(token, kbGrantDownload); !errors.Is(err, errKBExpired) {
		t.Fatalf("expired: %v", err)
	}
}

func TestKBTransferExpiredURL(t *testing.T) {
	now := time.Date(2026, 12, 1, 7, 0, 0, 0, time.UTC)
	tr := testTransfers(t, bytes.Repeat([]byte{1}, 32), nil)
	tr.now = func() time.Time { return now.Add(kbDownloadTTL) }
	down := tr.sign(kbGrant{Kind: kbGrantDownload, Tenant: "primary", Viewer: 7, Expires: now.Add(kbDownloadTTL).Unix(), File: "f"})
	up := tr.sign(kbGrant{Kind: kbGrantUpload, Tenant: "primary", Viewer: 7, Expires: now.Add(kbDownloadTTL).Unix(), Name: "a.md", OpID: "o"})
	for _, c := range []struct{ method, path string }{
		{http.MethodGet, KBDownloadPrefix + down},
		{http.MethodHead, KBDownloadPrefix + down},
		{http.MethodPut, KBUploadPrefix + up},
	} {
		w := httptest.NewRecorder()
		tr.ServeHTTP(w, httptest.NewRequest(c.method, "https://media.test"+c.path, strings.NewReader("x")))
		if w.Code != http.StatusForbidden || w.Header().Get("X-Content-Type-Options") != "nosniff" || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s expired: %d %v", c.method, w.Code, w.Header())
		}
		if c.method != http.MethodHead && !strings.Contains(w.Body.String(), `"kb_bad_url"`) {
			t.Errorf("%s expired body: %q", c.method, w.Body.String())
		}
	}
	w := httptest.NewRecorder()
	tr.ServeHTTP(w, httptest.NewRequest(http.MethodDelete, "https://media.test"+KBDownloadPrefix+down, nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("DELETE: %d", w.Code)
	}
}

func TestKBErrorMapping(t *testing.T) {
	for _, c := range []struct {
		err  error
		code connect.Code
		word string
	}{
		{&kb.ConflictError{Current: 4}, connect.CodeAborted, "kb_conflict"},
		{kb.ErrClosed, connect.CodeFailedPrecondition, "kb_closed"},
		{kb.ErrLogDamaged, connect.CodeFailedPrecondition, "kb_closed"},
		{kb.ErrNotFound, connect.CodeNotFound, "kb_not_found"},
		{kb.ErrForbidden, connect.CodePermissionDenied, "kb_forbidden"},
		{kb.ErrOpReused, connect.CodeInvalidArgument, "kb_op_reused"},
		{&kb.DuplicateError{}, connect.CodeAlreadyExists, "kb_duplicate"},
		{kb.ErrStorageFull, connect.CodeResourceExhausted, "kb_storage_full"},
		{kb.ErrNoFile, connect.CodeFailedPrecondition, "kb_no_file"},
		{kb.ErrPDFBlocked, connect.CodeFailedPrecondition, "kb_pdf_blocked"},
	} {
		var ce *connect.Error
		if !errors.As(kbError(c.err), &ce) || ce.Code() != c.code || !strings.HasPrefix(ce.Message(), c.word+":") {
			t.Errorf("%v: %v", c.err, kbError(c.err))
		}
	}
	if !strings.HasSuffix(kbError(&kb.ConflictError{Current: 4}).Error(), "current_version=4") {
		t.Fatal("the conflict does not name the current version")
	}
	// The switch's reason stays in the server's log.
	if msg := kbError(errors.Join(kb.ErrClosed, errors.New("state legacy, hold true"))).Error(); strings.Contains(msg, "hold") {
		t.Fatalf("closed tells its reason: %s", msg)
	}
	other := errors.New("db down")
	if kbError(other) != other {
		t.Fatal("an internal error was mapped")
	}
}
