package kb

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"app.local/server/internal/store"
	"app.local/server/internal/store/testdb"
	"github.com/jackc/pgx/v5"
)

const tenant = "primary"

// testClock is the time the fixtures start at.
var testClock = time.Date(2026, 12, 1, 3, 0, 0, 0, time.UTC)

func TestMain(m *testing.M) {
	code := testdb.Main(m)
	removeTestKeys()
	os.Exit(code)
}

func quiet() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

// fixture is a migrated database with the knowledge base set applied, a
// switch file and four accounts.
type fixture struct {
	t     *testing.T
	url   string
	st    *store.Store
	svc   *Service
	path  string
	clock time.Time
	// logDir is the privacy log every service of the fixture writes.
	logDir string
	// owner and other are plain users; operator is listed in
	// CHAT_OPERATOR_USER_IDS in production, which the knowledge base never
	// reads; gone is an account being deleted.
	owner, other, operator, gone int64
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	ctx := context.Background()
	url := testdb.New(t)
	if err := Migrate(ctx, url, quiet()); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.EnsureTenant(ctx, tenant, "hoandat.com", "hoandat.com"); err != nil {
		t.Fatal(err)
	}
	f := &fixture{t: t, url: url, st: st, path: filepath.Join(t.TempDir(), "switch.json"), clock: testClock, logDir: filepath.Join(t.TempDir(), "log")}
	user := func(sub, name string) int64 {
		u, err := st.UpsertIdPUser(ctx, tenant, store.IdPProfile{Sub: sub, PreferredUsername: name, Name: name})
		if err != nil {
			t.Fatal(err)
		}
		return u.ID
	}
	f.owner, f.other, f.operator, f.gone = user("acc_owner", "owner"), user("acc_other", "other"), user("acc_operator", "operator"), user("acc_gone", "gone")
	f.svc = f.service()
	return f
}

// service returns a new Service on the fixture's database and file, as a
// restarted process would.
func (f *fixture) service() *Service {
	f.t.Helper()
	svc, err := New(f.st.Pool(), tenant, f.path)
	if err != nil {
		f.t.Fatal(err)
	}
	svc.now = func() time.Time { return f.clock }
	if err := svc.EnablePrivacyLog(context.Background(), f.logConfig()); err != nil && !errors.Is(err, ErrClosed) {
		f.t.Fatal(err)
	}
	return svc
}

// logConfig is the fixture's privacy log, encrypted for the test key.
func (f *fixture) logConfig() LogConfig {
	return LogConfig{Dir: f.logDir, Recipient: testKeys(f.t).recipient}
}

func (f *fixture) connect(ctx context.Context) (*pgx.Conn, error) { return pgx.Connect(ctx, f.url) }

// to moves the switch through states, in order.
func (f *fixture) to(states ...State) {
	f.t.Helper()
	for _, s := range states {
		if err := Change(context.Background(), f.connect, f.path, func(sw Switch) (Switch, error) { sw.State = s; return sw, nil }); err != nil {
			f.t.Fatalf("to %s: %v", s, err)
		}
	}
}

func (f *fixture) hold(on bool) {
	f.t.Helper()
	if err := Change(context.Background(), f.connect, f.path, func(sw Switch) (Switch, error) { sw.Hold = on; return sw, nil }); err != nil {
		f.t.Fatalf("hold %t: %v", on, err)
	}
}

var toChat = []State{StateLegacy, StateFrozen, StateChatRead, StateChat}

// open is a fixture in state chat.
func open(t *testing.T) *fixture {
	f := newFixture(t)
	f.to(toChat...)
	return f
}

func (f *fixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.st.Pool().Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) count(sql string, args ...any) int {
	f.t.Helper()
	var n int
	if err := f.st.Pool().QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

// deleteAccount marks gone as being deleted, as the chat's erasure does.
func (f *fixture) deleteAccount(id int64) {
	f.exec(`UPDATE users SET deletion_requested_at = now(), deletion_reason = 'user' WHERE id = $1`, id)
}

// doc creates a note of owner.
func (f *fixture) doc(owner int64, title, markdown string) Document {
	f.t.Helper()
	d, err := f.svc.CreateDocument(context.Background(), Viewer{owner}, NewDocument{Title: title, Markdown: markdown, Kind: "note", Lang: "vi"}, "")
	if err != nil {
		f.t.Fatal(err)
	}
	return d
}

// publish makes a document public directly (SetPublication logs nothing
// for it, and tests that need many publish this way).
func (f *fixture) publish(id string) {
	f.exec(`UPDATE kb.documents SET is_public = true WHERE id = $1`, id)
}

func isErr(t *testing.T, err, want error, what string) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Fatalf("%s: got %v, want %v", what, err, want)
	}
}

// inbox is owner's «AI ghi» collection (a system root, as Capture makes
// it), made when missing.
func (f *fixture) inbox(owner int64) Collection {
	f.t.Helper()
	f.exec(`INSERT INTO kb.collections (id, tenant_id, owner_id, name, sort_order, purpose)
		VALUES (gen_random_uuid(), $1, $2, 'AI ghi', -1, 'ai_inbox') ON CONFLICT (owner_id, purpose) WHERE purpose IS NOT NULL DO NOTHING`, tenant, owner)
	c, err := scanCollection(f.st.Pool().QueryRow(context.Background(),
		`SELECT `+collectionColumns+` FROM kb.collections WHERE owner_id = $1 AND purpose = 'ai_inbox'`, owner))
	if err != nil {
		f.t.Fatal(err)
	}
	return c
}

// subCollection makes a collection named name under parent (empty: under
// owner's «AI ghi»): people no longer make collections, so a collection
// below a system one is what is left of nesting.
func (f *fixture) subCollection(owner int64, name, parent string) Collection {
	f.t.Helper()
	if parent == "" {
		parent = f.inbox(owner).ID
	}
	c, err := scanCollection(f.st.Pool().QueryRow(context.Background(), `
		INSERT INTO kb.collections (id, tenant_id, owner_id, parent_id, name) VALUES (gen_random_uuid(), $1, $2, $3, $4)
		RETURNING `+collectionColumns, tenant, owner, parent, name))
	if err != nil {
		f.t.Fatal(err)
	}
	return c
}

// place puts document id into collection coll ("" for none), as the
// package's own writes into a system collection do.
func (f *fixture) place(id, coll string) {
	f.t.Helper()
	f.exec(`UPDATE kb.documents SET collection_id = $2 WHERE id = $1`, id, nullIfEmpty(coll))
}
