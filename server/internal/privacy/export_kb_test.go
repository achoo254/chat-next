package privacy

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"app.local/server/internal/kb"
)

// fakeKB stands for kb.Service.
type fakeKB struct {
	exportErr error
	deleteErr error
	deleted   []int64
	files     map[string]string
}

func (k *fakeKB) DeleteAccount(_ context.Context, userID int64) (kb.AccountDeletion, error) {
	k.deleted = append(k.deleted, userID)
	return kb.AccountDeletion{Documents: 1}, k.deleteErr
}

func (k *fakeKB) ExportAccount(_ context.Context, userID int64, sink kb.ExportSink) error {
	if k.exportErr != nil {
		return k.exportErr
	}
	w, err := sink.Text("kb/documents.json")
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, `[{"owner":%d}]`, userID); err != nil {
		return err
	}
	for name, body := range k.files {
		w, ok, err := sink.File("kb/files/"+name, int64(len(body)))
		if err != nil {
			return err
		}
		if ok {
			if _, err := io.WriteString(w, body); err != nil {
				return err
			}
		}
	}
	return nil
}

func testService(t *testing.T, k KnowledgeBase, maxBytes int64) *Service {
	t.Helper()
	now := time.Date(2026, 12, 1, 3, 0, 0, 0, time.UTC)
	return &Service{cfg: Config{ExportDir: t.TempDir(), ExportMaxBytes: maxBytes}, kb: k,
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)), now: func() time.Time { return now }}
}

func zipNames(t *testing.T, b []byte) map[string]string {
	t.Helper()
	r, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, f := range r.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(rc)
		_ = rc.Close()
		out[f.Name] = string(body)
	}
	return out
}

// The knowledge base part goes into the ZIP; its files share the size cap
// left by the chat's files, and a closed knowledge base leaves the export
// without it instead of failing it.
func TestExportWritesKnowledgeBase(t *testing.T) {
	for name, c := range map[string]struct {
		kb       *fakeKB
		used     int64
		want     []string
		wantNot  []string
		wantFail bool
	}{
		"within the cap": {kb: &fakeKB{files: map[string]string{"a.md": "12345"}}, want: []string{"kb/documents.json", "kb/files/a.md"}},
		"over the cap": {kb: &fakeKB{files: map[string]string{"a.md": "12345"}}, used: 96,
			want: []string{"kb/documents.json"}, wantNot: []string{"kb/files/a.md"}},
		"closed":  {kb: &fakeKB{exportErr: fmt.Errorf("%w: frozen", kb.ErrClosed)}, wantNot: []string{"kb/documents.json"}},
		"failing": {kb: &fakeKB{exportErr: io.ErrUnexpectedEOF}, wantFail: true},
	} {
		t.Run(name, func(t *testing.T) {
			s := testService(t, c.kb, 100)
			var buf bytes.Buffer
			w := &exportWriter{s: s, ctx: context.Background(), job: &exportJob{id: 1, userID: 7}, zip: zip.NewWriter(&buf),
				reported: s.now(), mediaSum: c.used}
			err := w.writeKB()
			if c.wantFail != (err != nil) {
				t.Fatalf("writeKB: %v", err)
			}
			if err != nil {
				return
			}
			if err := w.zip.Close(); err != nil {
				t.Fatal(err)
			}
			got := zipNames(t, buf.Bytes())
			for _, n := range c.want {
				if _, ok := got[n]; !ok {
					t.Fatalf("%s missing from %v", n, got)
				}
			}
			for _, n := range c.wantNot {
				if _, ok := got[n]; ok {
					t.Fatalf("%s is in the export", n)
				}
			}
			if d, ok := got["kb/documents.json"]; ok && !strings.Contains(d, `"owner":7`) {
				t.Fatalf("exported another account: %s", d)
			}
		})
	}
	// Without the knowledge base the export has no kb/ at all.
	s := testService(t, nil, 100)
	var buf bytes.Buffer
	w := &exportWriter{s: s, ctx: context.Background(), job: &exportJob{id: 1, userID: 7}, zip: zip.NewWriter(&buf), reported: s.now()}
	if err := w.writeKB(); err != nil {
		t.Fatal(err)
	}
}

// The erasure deletes the knowledge base data; a closed knowledge base
// lets the erasure go on (its sweep deletes it later), another failure
// stops it for the job to retry.
func TestEraseKnowledgeBase(t *testing.T) {
	ctx := context.Background()
	ok := &fakeKB{}
	if err := testService(t, ok, 0).eraseKB(ctx, 9); err != nil || len(ok.deleted) != 1 || ok.deleted[0] != 9 {
		t.Fatalf("erase: %v %v", err, ok.deleted)
	}
	closed := &fakeKB{deleteErr: fmt.Errorf("%w: legacy", kb.ErrClosed)}
	if err := testService(t, closed, 0).eraseKB(ctx, 9); err != nil {
		t.Fatalf("closed: %v", err)
	}
	broken := &fakeKB{deleteErr: io.ErrUnexpectedEOF}
	if err := testService(t, broken, 0).eraseKB(ctx, 9); err == nil {
		t.Fatal("a failed deletion did not stop the erasure")
	}
	if err := testService(t, nil, 0).eraseKB(ctx, 9); err != nil {
		t.Fatal(err)
	}
}
