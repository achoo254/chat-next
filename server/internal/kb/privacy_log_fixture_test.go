package kb

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
)

// keyPair is an OpenPGP key made for the tests: recipient is its public
// key file, home a GnuPG home holding its secret key.
type keyPair struct{ recipient, home string }

var (
	keysOnce sync.Once
	keysDir  string
	keysErr  error
	keyRight keyPair
	keyOther keyPair
)

// testKeys returns the key the fixture logs are encrypted for; the other
// key opens none of them. The keys are made once per test binary, in a
// short path (the gpg agent's socket must fit).
func testKeys(t testing.TB) keyPair {
	t.Helper()
	keysOnce.Do(func() {
		if _, keysErr = exec.LookPath("gpg"); keysErr != nil {
			return
		}
		if keysDir, keysErr = os.MkdirTemp("/tmp", "kbgpg"); keysErr != nil {
			return
		}
		if keyRight, keysErr = makeKey(keysDir, "right"); keysErr != nil {
			return
		}
		keyOther, keysErr = makeKey(keysDir, "other")
	})
	if keysErr != nil {
		t.Fatalf("gpg is needed for the privacy log: %v", keysErr)
	}
	return keyRight
}

func otherKey(t testing.TB) keyPair {
	testKeys(t)
	return keyOther
}

func makeKey(dir, name string) (keyPair, error) {
	home := filepath.Join(dir, name)
	if err := os.Mkdir(home, 0o700); err != nil {
		return keyPair{}, err
	}
	gpg := []string{"--homedir", home, "--batch", "--quiet", "--pinentry-mode", "loopback", "--passphrase", ""}
	if out, err := exec.Command("gpg", append(gpg, "--quick-generate-key", name+" privacy log", "future-default", "default", "never")...).CombinedOutput(); err != nil {
		return keyPair{}, &exec.ExitError{Stderr: out}
	}
	pub := home + ".asc"
	if out, err := exec.Command("gpg", append(gpg, "--armor", "--output", pub, "--export")...).CombinedOutput(); err != nil {
		return keyPair{}, &exec.ExitError{Stderr: out}
	}
	return keyPair{recipient: pub, home: home}, nil
}

func removeTestKeys() {
	if keysDir == "" {
		return
	}
	for _, k := range []keyPair{keyRight, keyOther} {
		if k.home != "" {
			_ = exec.Command("gpgconf", "--homedir", k.home, "--kill", "all").Run()
		}
	}
	_ = os.RemoveAll(keysDir)
}

// frames reads the fixture's privacy log; it fails the test on damage.
func (f *fixture) frames() []frame {
	f.t.Helper()
	fs, err := readLog(f.logDir)
	if err != nil {
		f.t.Fatalf("read log: %v", err)
	}
	return fs
}

// events opens every event frame of the log with the right key.
func (f *fixture) events() []Event {
	f.t.Helper()
	var out []Event
	for _, fr := range f.frames() {
		if fr.kind != frameEvent {
			continue
		}
		ev, err := openEvent(context.Background(), fr, testKeys(f.t).home)
		if err != nil {
			f.t.Fatalf("open frame %d: %v", fr.seq, err)
		}
		out = append(out, ev)
	}
	return out
}

// marks returns the anchor's and the mark's frame numbers.
func (f *fixture) marks() (anchor, mark int64) {
	f.t.Helper()
	if err := f.st.Pool().QueryRow(context.Background(),
		`SELECT a.log_seq, m.log_seq FROM public.kb_anchor a, kb.log_mark m`).Scan(&anchor, &mark); err != nil {
		f.t.Fatal(err)
	}
	return anchor, mark
}

// pgTools finds pg_dump, pg_restore and psql of PostgreSQL 16, or skips.
func pgTools(t *testing.T) PGTools {
	t.Helper()
	home, _ := os.UserHomeDir()
	for _, dir := range []string{os.Getenv("PG_BIN"), filepath.Join(home, ".local/opt/postgresql-16.8/bin"), "/usr/lib/postgresql/16/bin", "/opt/homebrew/opt/postgresql@16/bin"} {
		if dir == "" {
			continue
		}
		if _, err := os.Stat(filepath.Join(dir, "pg_restore")); err == nil {
			return PGTools{Bin: dir}
		}
	}
	t.Skip("pg_dump, pg_restore and psql of PostgreSQL 16 not found (set PG_BIN)")
	return PGTools{}
}

// dump writes a custom-format dump of the fixture's whole database.
func (f *fixture) dump(tools PGTools) string {
	f.t.Helper()
	path := filepath.Join(f.t.TempDir(), "chat.dump")
	if out, err := tools.command(context.Background(), "pg_dump", "-Fc", "-f", path, "-d", f.url).CombinedOutput(); err != nil {
		f.t.Fatalf("pg_dump: %v: %s", err, out)
	}
	return path
}
