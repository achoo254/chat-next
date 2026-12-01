package kb

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"app.local/server/internal/media"
)

// failingObjects is storage whose part uploads fail while failParts is set.
type failingObjects struct {
	media.Objects
	failParts atomic.Bool
}

var errStorage = errors.New("storage down")

func (o *failingObjects) UploadPart(ctx context.Context, key, uploadID string, part int, body io.Reader, size int64) (media.Part, error) {
	if o.failParts.Load() {
		return media.Part{}, errStorage
	}
	return o.Objects.UploadPart(ctx, key, uploadID, part, body, size)
}

// fileEnv is a fixture with file storage on a local directory.
type fileEnv struct {
	*fixture
	root    string
	fs      *media.Filesystem
	objects *failingObjects
	temp    string
}

func withFiles(t *testing.T, f *fixture) *fileEnv {
	t.Helper()
	root := t.TempDir()
	fsys, err := media.NewFilesystem(root)
	if err != nil {
		t.Fatal(err)
	}
	e := &fileEnv{fixture: f, root: root, fs: fsys, objects: &failingObjects{Objects: fsys}, temp: t.TempDir()}
	if err := f.svc.EnableFiles(FilesConfig{Objects: e.objects, TempDir: e.temp}); err != nil {
		t.Fatal(err)
	}
	return e
}

// openFiles is a fixture in state chat with file storage.
func openFiles(t *testing.T) *fileEnv {
	return withFiles(t, open(t))
}

// objectExists reports whether key is stored.
func (e *fileEnv) objectExists(key string) bool {
	e.t.Helper()
	_, err := e.fs.Size(context.Background(), key)
	if errors.Is(err, media.ErrNotFound) {
		return false
	}
	if err != nil {
		e.t.Fatal(err)
	}
	return true
}

// objectFiles counts the stored objects under kb/ on disk.
func (e *fileEnv) kbObjects() int {
	e.t.Helper()
	n := 0
	err := filepath.WalkDir(filepath.Join(e.root, "objects", "kb"), func(_ string, d os.DirEntry, err error) error {
		if errors.Is(err, os.ErrNotExist) {
			return filepath.SkipDir
		}
		if err != nil {
			return err
		}
		if !d.IsDir() {
			n++
		}
		return nil
	})
	if err != nil {
		e.t.Fatal(err)
	}
	return n
}

// tempLeft counts the files left in the temporary directory.
func (e *fileEnv) tempLeft() int {
	e.t.Helper()
	entries, err := os.ReadDir(e.temp)
	if err != nil {
		e.t.Fatal(err)
	}
	return len(entries)
}

func (e *fileEnv) keyOf(fileID string) string {
	e.t.Helper()
	var key string
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT object_key FROM kb.files WHERE id = $1`, fileID).Scan(&key); err != nil {
		e.t.Fatal(err)
	}
	return key
}

func (e *fileEnv) upload(v Viewer, name string, data []byte) (StoredFile, error) {
	return e.svc.UploadFile(context.Background(), v, NewFile{Name: name, Body: bytes.NewReader(data)}, "")
}

func (e *fileEnv) mustUpload(v Viewer, name string, data []byte) StoredFile {
	e.t.Helper()
	sf, err := e.upload(v, name, data)
	if err != nil {
		e.t.Fatalf("upload %s: %v", name, err)
	}
	return sf
}

// readAll opens the file for v and returns its bytes.
func (e *fileEnv) readFile(v Viewer, id string) ([]byte, error) {
	d, err := e.svc.OpenFile(context.Background(), v, id)
	if err != nil {
		return nil, err
	}
	defer func() { _ = d.Body.Close() }()
	return io.ReadAll(d.Body)
}

func hexSHA(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// zipOf builds a zip of the named entries, deflated.
func zipOf(t *testing.T, entries ...[2]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, e := range entries {
		fw, err := w.Create(e[0])
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fw.Write([]byte(e[1])); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// docx is a minimal Word file with text.
func docx(t *testing.T, text string) []byte {
	return zipOf(t, [2]string{"[Content_Types].xml", "<Types/>"}, [2]string{"word/document.xml", "<w:document>" + text + "</w:document>"})
}

// zipBomb is an Office-looking zip with one part of n zero bytes.
func zipBomb(t *testing.T, n int) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, name := range []string{"[Content_Types].xml", "word/document.xml"} {
		fw, err := w.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if name == "word/document.xml" {
			zero := make([]byte, 1<<20)
			for written := 0; written < n; written += len(zero) {
				if _, err := fw.Write(zero); err != nil {
					t.Fatal(err)
				}
			}
		} else if _, err := fw.Write([]byte("<Types/>")); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// overlapping duplicates the central directory record of the zip's last
// entry under another name: two parts then share one run of packed bytes,
// the trick of a zip bomb without nesting.
func overlapping(t *testing.T, z []byte, name string) []byte {
	t.Helper()
	end := bytes.LastIndex(z, []byte("PK\x05\x06"))
	if end < 0 {
		t.Fatal("no end record")
	}
	count := binary.LittleEndian.Uint16(z[end+10:])
	dirSize := binary.LittleEndian.Uint32(z[end+12:])
	dirStart := binary.LittleEndian.Uint32(z[end+16:])
	dir := z[dirStart : dirStart+dirSize]
	// The last record of the directory.
	at, last := 0, 0
	for at < len(dir) {
		last = at
		nameLen := int(binary.LittleEndian.Uint16(dir[at+28:]))
		extraLen := int(binary.LittleEndian.Uint16(dir[at+30:]))
		commentLen := int(binary.LittleEndian.Uint16(dir[at+32:]))
		at += 46 + nameLen + extraLen + commentLen
	}
	rec := append([]byte(nil), dir[last:last+46]...)
	binary.LittleEndian.PutUint16(rec[28:], uint16(len(name)))
	binary.LittleEndian.PutUint16(rec[30:], 0)
	binary.LittleEndian.PutUint16(rec[32:], 0)
	rec = append(rec, name...)
	out := append([]byte(nil), z[:dirStart+dirSize]...)
	out = append(out, rec...)
	tail := append([]byte(nil), z[end:]...)
	binary.LittleEndian.PutUint16(tail[8:], count+1)
	binary.LittleEndian.PutUint16(tail[10:], count+1)
	binary.LittleEndian.PutUint32(tail[12:], dirSize+uint32(len(rec)))
	return append(out, tail...)
}

// cutReader returns n bytes of data, then fails: a body cut short.
type cutReader struct {
	data []byte
	n    int
}

func (r *cutReader) Read(p []byte) (int, error) {
	if r.n <= 0 {
		return 0, io.ErrUnexpectedEOF
	}
	k := copy(p, r.data[:min(len(r.data), r.n)])
	r.data, r.n = r.data[k:], r.n-k
	return k, nil
}
