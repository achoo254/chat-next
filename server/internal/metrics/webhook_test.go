package metrics

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"app.local/server/internal/metrics/reader"
	"app.local/server/internal/ratelimit"
	"app.local/server/internal/sealbox"
)

// Every number below is made up.

const hookOrigin = "https://chat.example.test"

type hookFixture struct {
	*sourceFixture
	mux   *http.ServeMux
	board int64
	key   []byte
}

func newHookFixture(t *testing.T) *hookFixture {
	f := &hookFixture{sourceFixture: newSourceFixture(t), mux: http.NewServeMux(), key: bytes.Repeat([]byte{7}, 32)}
	if err := f.svc.EnableWebhooks(WebhookConfig{
		SessionKey: f.key, Limiter: ratelimit.NewMemory(), PublicOrigin: hookOrigin,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}); err != nil {
		t.Fatal(err)
	}
	for _, route := range WebhookRoutes {
		f.mux.Handle(route, f.svc)
	}
	b, err := f.svc.CreateBoard(f.ctx, f.a, "Sales", "")
	if err != nil {
		t.Fatal(err)
	}
	f.board = b.ID
	return f
}

// post sends body to a webhook URL and returns the status and the JSON
// answer.
func (f *hookFixture) post(hookURL, contentType, body string) (int, map[string]any) {
	f.t.Helper()
	u, err := url.Parse(hookURL)
	if err != nil {
		f.t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, hookURL, strings.NewReader(body))
	req.Host = u.Host
	req.Header.Set("Content-Type", contentType)
	rec := httptest.NewRecorder()
	f.mux.ServeHTTP(rec, req)
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		f.t.Fatalf("answer %d %q: %v", rec.Code, rec.Body.String(), err)
	}
	return rec.Code, out
}

func (f *hookFixture) webhookSource(name string) (Source, string) {
	f.t.Helper()
	src, err := f.svc.CreateSource(f.ctx, f.a, NewSource{BoardID: f.board, Name: name, Kind: "webhook"}, "")
	if err != nil {
		f.t.Fatal(err)
	}
	hook, err := f.svc.WebhookURL(f.ctx, f.a, src.ID)
	if err != nil {
		f.t.Fatal(err)
	}
	if !strings.HasPrefix(hook.URL, hookOrigin+WebhookPathPrefix+src.WebhookID+"/") || hook.RotatedAt != nil {
		f.t.Fatalf("url %+v", hook)
	}
	return src, hook.URL
}

func (f *hookFixture) bind(sourceID, templateID int64, key, name, unit, period string) int64 {
	f.t.Helper()
	m, err := f.svc.CreateMetric(f.ctx, f.a, f.board, MetricInput{Name: name, Unit: unit, Period: period}, "")
	if err != nil {
		f.t.Fatal(err)
	}
	if _, err := f.svc.SetBinding(f.ctx, f.a, m.ID, Binding{SourceID: sourceID, TemplateID: templateID, FieldKey: key}); err != nil {
		f.t.Fatal(err)
	}
	return m.ID
}

func TestWebhookSource(t *testing.T) {
	f := newHookFixture(t)
	src, hookURL := f.webhookSource("Shop system")
	tpl, err := f.svc.CreateKeysTemplate(f.ctx, f.a, src.ID, []KeyField{{Key: "revenue", Unit: "tr"}, {Key: "signups"}}, "")
	if err != nil {
		t.Fatal(err)
	}
	revenue := f.bind(src.ID, tpl.ID, "revenue", "Revenue", "tr", "day")
	signups := f.bind(src.ID, tpl.ID, "signups", "Signups", "", "day")

	code, out := f.post(hookURL, "application/json", `{"revenue": 842.5, "signups": "37", "period": "2026-11-24"}`)
	if code != http.StatusOK || out["status"] != "read" || out["values"] != float64(2) {
		t.Fatalf("json: %d %v", code, out)
	}
	if got := f.value(revenue, "2026-11-24"); got != "842.5" {
		t.Fatalf("revenue %s", got)
	}
	if got := f.value(signups, "2026-11-24"); got != "37" {
		t.Fatalf("signups %s", got)
	}
	// A Vietnamese number in text, a month period.
	if code, out := f.post(hookURL, "application/json", `{"revenue": "1.093,75 tr", "period": "2026-10"}`); code != http.StatusOK || out["status"] != "read" {
		t.Fatalf("text number: %d %v", code, out)
	}
	if got := f.value(revenue, "2026-10-01"); got != "1093.75" {
		t.Fatalf("month value %s", got)
	}

	// Bad payloads: 400 and a dead letter each.
	for _, body := range []string{`{"revenue": `, `[1, 2]`, `{"revenue": true}`, `{"revenue": 5, "period": "2026-13-01"}`, "   "} {
		if code, out := f.post(hookURL, "application/json", body); code != http.StatusBadRequest || out["error"] != "invalid_payload" {
			t.Errorf("%q: %d %v", body, code, out)
		}
	}
	dead, err := f.svc.ListDeadLetters(f.ctx, f.a, src.ID)
	if err != nil || len(dead) != 5 || dead[0].Status != http.StatusBadRequest {
		t.Fatalf("dead letters %d %v", len(dead), err)
	}
	if code, out := f.post(hookURL, "text/plain", strings.Repeat("x", WebhookBodyMax+1)); code != http.StatusRequestEntityTooLarge {
		t.Fatalf("too large: %d %v", code, out)
	}
	if dead, _ = f.svc.ListDeadLetters(f.ctx, f.a, src.ID); len(dead) != 6 || !dead[0].Truncated || len(dead[0].Body) != deadLetterBodyMax {
		t.Fatalf("too large letter %+v", dead[0])
	}

	// Plain text through a text template taught from a pasted sample.
	sample := "Báo cáo 25/11/2026\nDoanh thu: 905,5 tr\nĐăng ký mới: 41"
	marks := []reader.Mark{mark(t, "revenue", sample, "905,5"), mark(t, "signups", sample, "41")}
	if res, err := f.svc.PreviewText(f.ctx, f.a, src.ID, sample, marks); err != nil || res.Status != "read" || len(res.Values) != 2 {
		t.Fatalf("preview text: %+v %v", res, err)
	}
	text, err := f.svc.CreateTextTemplate(f.ctx, f.a, src.ID, sample, marks, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetBinding(f.ctx, f.a, revenue, Binding{SourceID: src.ID, TemplateID: text.ID, FieldKey: "revenue"}); err != nil {
		t.Fatal(err)
	}
	if code, out := f.post(hookURL, "text/plain", "Báo cáo 26/11/2026\nDoanh thu: 1.012,25 tr\nĐăng ký mới: 29"); code != http.StatusOK || out["status"] != "read" {
		t.Fatalf("text body: %d %v", code, out)
	}
	if got := f.value(revenue, "2026-11-26"); got != "1012.25" {
		t.Fatalf("text revenue %s", got)
	}

	// The token: a wrong one, another source's id, and the old one after a
	// rotation all answer 404.
	u, _ := url.Parse(hookURL)
	parts := strings.Split(u.Path, "/")
	token := parts[len(parts)-1]
	wrong := hookOrigin + WebhookPathPrefix + src.WebhookID + "/" + strings.Repeat("A", len(token))
	if code, _ := f.post(wrong, "application/json", `{"revenue": 1}`); code != http.StatusNotFound {
		t.Fatalf("wrong token: %d", code)
	}
	other, otherURL := f.webhookSource("Other system")
	if code, _ := f.post(hookOrigin+WebhookPathPrefix+other.WebhookID+"/"+token, "application/json", `{"revenue": 1}`); code != http.StatusNotFound {
		t.Fatalf("token of another source: %d", code)
	}
	if code, _ := f.post(strings.Replace(hookURL, hookOrigin, "https://elsewhere.example.test", 1), "application/json", `{}`); code != http.StatusNotFound {
		t.Fatalf("another host: %d", code)
	}
	rotated, err := f.svc.RotateWebhook(f.ctx, f.a, src.ID)
	if err != nil || rotated == hookURL {
		t.Fatalf("rotate: %v", err)
	}
	if code, _ := f.post(hookURL, "application/json", `{"revenue": 1, "period": "2026-11-27"}`); code != http.StatusNotFound {
		t.Fatalf("old token after rotation: %d", code)
	}
	if code, _ := f.post(rotated, "application/json", `{"revenue": 77.5, "period": "2026-11-27"}`); code != http.StatusOK {
		t.Fatalf("new token: %d", code)
	}
	if hook, err := f.svc.WebhookURL(f.ctx, f.a, src.ID); err != nil || hook.URL != rotated || hook.RotatedAt == nil {
		t.Fatalf("url after rotation %+v %v", hook, err)
	}

	// Another account sees nothing of the source.
	if _, err := f.svc.WebhookURL(f.ctx, f.b, src.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their url: %v", err)
	}
	if _, err := f.svc.RotateWebhook(f.ctx, f.b, src.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their rotation: %v", err)
	}
	if _, err := f.svc.ListDeadLetters(f.ctx, f.b, src.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their dead letters: %v", err)
	}

	// A paused source refuses.
	if _, err := f.svc.SetSourcePaused(f.ctx, f.a, other.ID, true); err != nil {
		t.Fatal(err)
	}
	if code, out := f.post(otherURL, "application/json", `{"revenue": 1}`); code != http.StatusForbidden {
		t.Fatalf("paused: %d %v", code, out)
	}

	// The rate limit: the burst, then 429.
	limited := false
	for range 120 {
		code, _ := f.post(rotated, "application/json", `{"unknown": 1}`)
		if code == http.StatusTooManyRequests {
			limited = true
			break
		}
	}
	if !limited {
		t.Fatal("never rate limited")
	}

	// Key rotation: tokens sealed again under the new key keep their URL.
	next := bytes.Repeat([]byte{9}, 32)
	n, err := ResealWebhookTokens(f.ctx, f.st.Pool(), next, f.key)
	if err != nil || n.Resealed != 2 || n.Unreadable != 0 {
		t.Fatalf("reseal %+v %v", n, err)
	}
	box, err := sealbox.New(next, webhookTokenPurpose)
	if err != nil {
		t.Fatal(err)
	}
	var sealed []byte
	if err := f.st.Pool().QueryRow(f.ctx, `SELECT secret_sealed FROM metrics.sources WHERE id = $1`, src.ID).Scan(&sealed); err != nil {
		t.Fatal(err)
	}
	if plain, err := box.Open(sealed, webhookAAD(src.WebhookID)); err != nil || !strings.HasSuffix(rotated, "/"+string(plain)) {
		t.Fatalf("resealed token: %v", err)
	}
}

func TestManualSource(t *testing.T) {
	f := newHookFixture(t)
	src, err := f.svc.CreateSource(f.ctx, f.a, NewSource{BoardID: f.board, Name: "Typed", Kind: "manual"}, "")
	if err != nil {
		t.Fatal(err)
	}
	m, err := f.svc.CreateMetric(f.ctx, f.a, f.board, MetricInput{Name: "Visits", Period: "week"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetPoint(f.ctx, f.a, m.ID, src.ID, day(2026, 11, 26), "318"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetPoint(f.ctx, f.a, m.ID, src.ID, day(2026, 11, 27), "322"); err != nil {
		t.Fatal(err)
	}
	// A note on the metric's week, and one on a day of the board.
	note, err := f.svc.AddNote(f.ctx, f.a, src.ID, m.ID, day(2026, 11, 26), "  Holiday week, fewer visits  ")
	if err != nil {
		t.Fatal(err)
	}
	if note.Text != "Holiday week, fewer visits" || !note.PeriodStart.Equal(day(2026, 11, 23)) {
		t.Fatalf("note %+v", note)
	}
	plain, err := f.svc.AddNote(f.ctx, f.a, src.ID, 0, day(2026, 11, 28), "Site moved to a new host")
	if err != nil || !plain.PeriodStart.Equal(day(2026, 11, 28)) || plain.MetricID != 0 {
		t.Fatalf("day note %+v %v", plain, err)
	}
	if err := f.svc.DeleteNote(f.ctx, f.a, plain.ID); err != nil {
		t.Fatal(err)
	}
	notes, err := f.svc.ListNotes(f.ctx, f.a, f.board)
	if err != nil || len(notes) != 1 || notes[0].ID != note.ID {
		t.Fatalf("notes %+v %v", notes, err)
	}
	entries, err := f.svc.ListEntries(f.ctx, f.a, f.board)
	if err != nil {
		t.Fatal(err)
	}
	var kinds []string
	for _, e := range entries {
		kinds = append(kinds, e.Kind+":"+e.Value)
	}
	if strings.Join(kinds, ",") != "note_deleted:,note:,note:,value:322,value:318" {
		t.Fatalf("log %v", kinds)
	}

	// Another account: no note, no value, no list on this board.
	if _, err := f.svc.AddNote(f.ctx, f.b, src.ID, 0, day(2026, 11, 28), "x"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their note: %v", err)
	}
	if _, err := f.svc.SetPoint(f.ctx, f.b, m.ID, src.ID, day(2026, 11, 28), "5"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their value: %v", err)
	}
	if err := f.svc.DeleteNote(f.ctx, f.b, note.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their delete: %v", err)
	}
	if _, err := f.svc.ListNotes(f.ctx, f.b, f.board); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their notes: %v", err)
	}
	if _, err := f.svc.ListEntries(f.ctx, f.b, f.board); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their log: %v", err)
	}
	if _, err := f.svc.AddNote(f.ctx, f.c, src.ID, 0, day(2026, 11, 28), "x"); !errors.Is(err, ErrDisabled) {
		t.Fatalf("not allowed: %v", err)
	}
	// Bounds.
	if _, err := f.svc.AddNote(f.ctx, f.a, src.ID, 0, day(2026, 11, 28), strings.Repeat("a", MaxNoteRunes+1)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("long note: %v", err)
	}
	if _, err := f.svc.AddNote(f.ctx, f.a, src.ID, 0, day(2026, 11, 28), " "); !errors.Is(err, ErrInvalid) {
		t.Fatalf("empty note: %v", err)
	}
	// A text template from a sample is for webhook sources only.
	sample := "Visits: 12"
	if _, err := f.svc.CreateTextTemplate(f.ctx, f.a, src.ID, sample, []reader.Mark{mark(t, "visits", sample, "12")}, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("text template on a manual source: %v", err)
	}
}
