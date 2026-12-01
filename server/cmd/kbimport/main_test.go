package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"app.local/server/internal/kb"
)

func TestUsage(t *testing.T) {
	none := func(string) (string, bool) { return "", false }
	for name, tc := range map[string]struct {
		args []string
		code int
		says string
	}{
		"no command":      {nil, 2, "usage"},
		"unknown command": {[]string{"restore"}, 2, "unknown command"},
		"bad flag":        {[]string{"dry-run", "-nope"}, 2, "nope"},
		"no config":       {[]string{"dry-run"}, 1, "invalid configuration"},
	} {
		t.Run(name, func(t *testing.T) {
			var out, errOut bytes.Buffer
			if code := run(context.Background(), tc.args, none, &out, &errOut); code != tc.code || !strings.Contains(errOut.String(), tc.says) {
				t.Fatalf("code %d, stderr %q", code, errOut.String())
			}
		})
	}
}

func TestOpenStaysInside(t *testing.T) {
	dir := t.TempDir()
	files, images := filepath.Join(dir, "files"), filepath.Join(dir, "img")
	for _, d := range []string{files, filepath.Join(images, "a")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(files, "k1"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "secret"), []byte("s"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, "secret"), filepath.Join(files, "link")); err != nil {
		t.Fatal(err)
	}
	s := &source{filesDir: files, images: images}
	if r, err := s.openFile("k1"); err != nil {
		t.Fatal(err)
	} else {
		_ = r.Close()
	}
	for _, key := range []string{"../secret", "link", "", ".hidden", "a/b"} {
		if r, err := s.openFile(key); err == nil {
			_ = r.Close()
			t.Errorf("opened storage key %q", key)
		}
	}
	for _, p := range []string{"/content-img/../../secret", "/other/a.png", "/content-img/"} {
		if r, err := s.openImage(p); err == nil {
			_ = r.Close()
			t.Errorf("opened image %q", p)
		}
	}
}

func TestImagesAndSums(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "dns"), 0o700); err != nil {
		t.Fatal(err)
	}
	body := []byte("\x89PNG image")
	if err := os.WriteFile(filepath.Join(dir, "dns", "so-do.png"), body, 0o600); err != nil {
		t.Fatal(err)
	}
	images, err := readImages(dir)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(body)
	want := hex.EncodeToString(sum[:])
	if len(images) != 1 || images[0].Path != "/content-img/dns/so-do.png" || images[0].SHA256 != want {
		t.Fatalf("images: %+v", images)
	}
	list := filepath.Join(t.TempDir(), "sums")
	write := func(s string) {
		if err := os.WriteFile(list, []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(want + "  ./dns/so-do.png\n")
	if err := checkImageSums(images, list); err != nil {
		t.Fatal(err)
	}
	write(strings.Repeat("0", 64) + "  dns/so-do.png\n")
	if err := checkImageSums(images, list); !errors.Is(err, kb.ErrImportStop) {
		t.Fatalf("another hash: %v", err)
	}
	write(want + "  dns/so-do.png\n" + want + "  dns/missing.png\n")
	if err := checkImageSums(images, list); !errors.Is(err, kb.ErrImportStop) {
		t.Fatalf("an image only on production: %v", err)
	}
}

func TestReadIDs(t *testing.T) {
	p := filepath.Join(t.TempDir(), "ids")
	if err := os.WriteFile(p, []byte("# approved 01/12\nAAAAAAAA-0000-4000-8000-000000000001  # a hidden text\n\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	ids, err := readIDs(p)
	if err != nil || len(ids) != 1 || ids[0] != "aaaaaaaa-0000-4000-8000-000000000001" {
		t.Fatalf("%v %v", ids, err)
	}
}
