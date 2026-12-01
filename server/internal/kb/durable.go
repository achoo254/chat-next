package kb

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// durableStep, when a test sets it, sees every step of a durable write; a
// non-nil answer makes that step fail.
var durableStep func(step string) error

func step(name string) error {
	if durableStep != nil {
		return durableStep(name)
	}
	return nil
}

func syncFile(f *os.File, name string) error {
	if err := step(name); err != nil {
		return err
	}
	return f.Sync() // F_FULLFSYNC on macOS, fsync on Linux
}

// syncDir makes the names created or renamed in dir durable. A failure is
// an error: the caller must not report success.
func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer func() { _ = d.Close() }()
	return syncFile(d, "fsync-dir")
}

// tempPrefix names the temporary files of replaceFile next to path, so a
// later change can remove the ones a crash left.
func tempPrefix(path string) string {
	return "." + filepath.Base(path) + ".tmp-"
}

// replaceFile replaces path in one durable step: readers see the old bytes
// or the new ones, and once it returns the new ones survive a power cut. An
// error after the rename (syncing the directory) still leaves the new bytes
// in place: the caller must not read an error as "unchanged".
func replaceFile(path string, data []byte) (err error) {
	tmp, err := os.CreateTemp(filepath.Dir(path), tempPrefix(path)+"*")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = tmp.Close()
			_ = os.Remove(tmp.Name())
		}
	}()
	if err = tmp.Chmod(0o600); err != nil {
		return err
	}
	if _, err = tmp.Write(data); err != nil {
		return err
	}
	if err = syncFile(tmp, "fsync-file"); err != nil {
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	if err = step("rename"); err != nil {
		return err
	}
	if err = os.Rename(tmp.Name(), path); err != nil {
		return fmt.Errorf("replace: %w", err)
	}
	if err := syncDir(filepath.Dir(path)); err != nil {
		return fmt.Errorf("the new file is in place but its directory is not synced: %w", err)
	}
	return nil
}

// removeStaleTemps removes the temporary files an interrupted replaceFile
// left next to path. Only called while holding the change lock.
func removeStaleTemps(path string) error {
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil {
		return err
	}
	prefix := tempPrefix(path)
	for _, e := range entries {
		if e.Type().IsRegular() && strings.HasPrefix(e.Name(), prefix) {
			if err := os.Remove(filepath.Join(filepath.Dir(path), e.Name())); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	return nil
}
