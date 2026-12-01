package kb

import (
	"archive/zip"
	"bytes"
	"cmp"
	"errors"
	"fmt"
	"io"
	"path"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"app.local/server/internal/media"
	"golang.org/x/text/unicode/norm"
)

// FileKind is one of the five kinds of file the knowledge base stores, by
// the extension of its name; its content must turn out to be that kind.
type FileKind string

// The kinds a user stores.
const (
	KindDOCX FileKind = "docx"
	KindXLSX FileKind = "xlsx"
	KindPPTX FileKind = "pptx"
	KindPDF  FileKind = "pdf"
	KindMD   FileKind = "md"
)

// mimeOf is the type stored and served for each kind.
var mimeOf = map[FileKind]string{
	KindDOCX: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	KindXLSX: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	KindPPTX: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	KindPDF:  "application/pdf",
	KindMD:   "text/markdown; charset=utf-8",
}

var extensionKinds = map[string]FileKind{
	"docx": KindDOCX, "xlsx": KindXLSX, "pptx": KindPPTX, "pdf": KindPDF, "md": KindMD, "markdown": KindMD,
}

// kindOfName is the kind a file name claims by its extension (any case);
// empty for any other name.
func kindOfName(name string) FileKind {
	ext := strings.TrimPrefix(path.Ext(name), ".")
	return extensionKinds[strings.ToLower(ext)]
}

// imageTypes are the types an article image may have: raster images only,
// as media.Sniff reads them (never SVG or anything a browser runs).
var imageTypes = []string{"image/jpeg", "image/png", "image/gif", "image/webp"}

// MaxNameChars bounds a kept file name (the document's title).
const MaxNameChars = MaxTitleChars

// cleanFileName is the name as sent made safe to keep and show: its last
// path element, NFC, without control or format characters (bidi
// overrides), at most MaxNameChars with the extension kept. Never used on
// disk: objects are stored under random keys.
func cleanFileName(raw string) string {
	name := strings.ToValidUTF8(raw, "")
	if i := strings.LastIndexAny(name, `/\`); i >= 0 {
		name = name[i+1:]
	}
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, norm.NFC.String(name))
	name = strings.TrimSpace(name)
	if name == "." || name == ".." {
		return ""
	}
	if utf8.RuneCountInString(name) <= MaxNameChars {
		return name
	}
	ext := path.Ext(name)
	if utf8.RuneCountInString(ext) > 10 {
		ext = ""
	}
	runes := []rune(strings.TrimSuffix(name, ext))
	return string(runes[:MaxNameChars-utf8.RuneCountInString(ext)]) + ext
}

// Bounds of an Office file (a zip) beyond which it is refused as a
// possible zip bomb. A 25 MB document has a few hundred parts and unpacks
// to well under these.
const (
	maxZipEntries = 10_000
	// maxUnpackedBytes bounds all entries unpacked together.
	maxUnpackedBytes = 512 << 20
	// maxEntryRatio bounds how much one large entry may grow when
	// unpacked; text compresses about tenfold.
	maxEntryRatio     = 200
	ratioCheckedAbove = 1 << 20
)

var (
	pdfMagic = []byte("%PDF-")
	oleMagic = []byte{0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1}
	zipMagic = []byte("PK\x03\x04")
)

// ooxmlParts is the part only that kind of Office package has.
var ooxmlParts = []struct {
	part string
	kind FileKind
}{
	{"word/document.xml", KindDOCX},
	{"xl/workbook.xml", KindXLSX},
	{"ppt/presentation.xml", KindPPTX},
}

// checkContent reads what the file of size bytes really is, from its bytes
// alone, and refuses it unless it is want: ErrWrongContent, ErrEncrypted
// for a password-protected (or pre-2007) Office file, ErrUnsafeArchive for
// an Office file that would unpack to too much.
func checkContent(r io.ReaderAt, size int64, want FileKind) error {
	if size == 0 {
		return fmt.Errorf("%w: the file is empty", ErrWrongContent)
	}
	head := make([]byte, 8)
	n, err := r.ReadAt(head, 0)
	if err != nil && !errors.Is(err, io.EOF) {
		return fmt.Errorf("kb: read file: %w", err)
	}
	head = head[:n]
	office := want == KindDOCX || want == KindXLSX || want == KindPPTX
	switch {
	case bytes.HasPrefix(head, pdfMagic):
		return expect(want, KindPDF)
	case bytes.Equal(head, oleMagic):
		if office {
			return fmt.Errorf("%w: remove the password and save it as .%s again", ErrEncrypted, want)
		}
		return fmt.Errorf("%w: not a .%s file", ErrWrongContent, want)
	case bytes.HasPrefix(head, zipMagic):
		if !office {
			return fmt.Errorf("%w: not a .%s file", ErrWrongContent, want)
		}
		got, err := officeKind(r, size)
		if err != nil {
			return err
		}
		return expect(want, got)
	}
	if want != KindMD {
		return fmt.Errorf("%w: not a .%s file", ErrWrongContent, want)
	}
	return checkText(io.NewSectionReader(r, 0, size))
}

func expect(want, got FileKind) error {
	if want != got {
		return fmt.Errorf("%w: the content is .%s, not .%s", ErrWrongContent, got, want)
	}
	return nil
}

// officeKind checks an Office package and returns its kind. Its directory
// must be sound, and its entries must not overlap, be encrypted, or unpack
// to more than the bounds; every entry is unpacked once to prove its stated
// size and checksum, so later readers can trust them.
func officeKind(r io.ReaderAt, size int64) (FileKind, error) {
	zr, err := zip.NewReader(r, size)
	if err != nil {
		return "", fmt.Errorf("%w: not a readable Office file", ErrWrongContent)
	}
	if len(zr.File) > maxZipEntries {
		return "", fmt.Errorf("%w: %d parts", ErrUnsafeArchive, len(zr.File))
	}
	type span struct{ start, end int64 }
	spans := make([]span, 0, len(zr.File))
	var declared uint64
	names := map[string]bool{}
	for _, f := range zr.File {
		if f.Flags&0x1 != 0 {
			return "", fmt.Errorf("%w: a part is encrypted", ErrEncrypted)
		}
		declared += f.UncompressedSize64
		if declared > maxUnpackedBytes {
			return "", fmt.Errorf("%w: it unpacks to more than %d MB", ErrUnsafeArchive, maxUnpackedBytes>>20)
		}
		if f.UncompressedSize64 > ratioCheckedAbove && f.UncompressedSize64/max(f.CompressedSize64, 1) > maxEntryRatio {
			return "", fmt.Errorf("%w: a part grows more than %d times", ErrUnsafeArchive, maxEntryRatio)
		}
		start, err := f.DataOffset()
		if err != nil {
			return "", fmt.Errorf("%w: not a readable Office file", ErrWrongContent)
		}
		if f.CompressedSize64 > uint64(size) {
			return "", fmt.Errorf("%w: a part is larger than the file", ErrUnsafeArchive)
		}
		spans = append(spans, span{start, start + int64(f.CompressedSize64)})
		names[f.Name] = true
	}
	// Parts sharing their packed bytes make a small file unpack many times
	// over: each part must have bytes of its own.
	slices.SortFunc(spans, func(a, b span) int { return cmp.Compare(a.start, b.start) })
	for i, s := range spans {
		if s.end > size || (i > 0 && s.start < spans[i-1].end) {
			return "", fmt.Errorf("%w: parts overlap", ErrUnsafeArchive)
		}
	}
	var unpacked int64
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			return "", fmt.Errorf("%w: not a readable Office file", ErrWrongContent)
		}
		n, err := io.Copy(io.Discard, io.LimitReader(rc, maxUnpackedBytes-unpacked+1))
		_ = rc.Close()
		unpacked += n
		if unpacked > maxUnpackedBytes {
			return "", fmt.Errorf("%w: it unpacks to more than %d MB", ErrUnsafeArchive, maxUnpackedBytes>>20)
		}
		if err != nil {
			return "", fmt.Errorf("%w: a part is damaged", ErrWrongContent)
		}
	}
	if !names["[Content_Types].xml"] {
		return "", fmt.Errorf("%w: not an Office file", ErrWrongContent)
	}
	var kinds []FileKind
	for _, p := range ooxmlParts {
		if names[p.part] {
			kinds = append(kinds, p.kind)
		}
	}
	if len(kinds) != 1 {
		return "", fmt.Errorf("%w: not a Word, Excel or PowerPoint file", ErrWrongContent)
	}
	return kinds[0], nil
}

// checkText accepts UTF-8 text without control characters other than tab,
// line breaks and form feed: what a Markdown file is.
func checkText(r io.Reader) error {
	buf := make([]byte, 64<<10)
	var carry []byte
	for {
		n, err := r.Read(buf)
		chunk := append(carry, buf[:n]...)
		carry = nil
		if err == nil {
			// Keep an incomplete last character for the next chunk.
			for i := 1; i <= utf8.UTFMax && i <= len(chunk); i++ {
				if utf8.RuneStart(chunk[len(chunk)-i]) {
					if !utf8.FullRune(chunk[len(chunk)-i:]) {
						carry = append([]byte(nil), chunk[len(chunk)-i:]...)
						chunk = chunk[:len(chunk)-i]
					}
					break
				}
			}
		}
		for len(chunk) > 0 {
			c, size := utf8.DecodeRune(chunk)
			if c == utf8.RuneError && size <= 1 {
				return fmt.Errorf("%w: not UTF-8 text", ErrWrongContent)
			}
			if (c < 0x20 && c != '\t' && c != '\n' && c != '\r' && c != '\f') || c == 0x7f {
				return fmt.Errorf("%w: not a text file", ErrWrongContent)
			}
			chunk = chunk[size:]
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("kb: read file: %w", err)
		}
	}
}

// checkImage returns the type of an article image, refusing anything but
// the raster types of imageTypes.
func checkImage(r io.ReaderAt, size int64) (string, error) {
	head := make([]byte, 512)
	n, err := r.ReadAt(head, 0)
	if err != nil && !errors.Is(err, io.EOF) {
		return "", fmt.Errorf("kb: read file: %w", err)
	}
	if size == 0 {
		return "", fmt.Errorf("%w: the file is empty", ErrWrongContent)
	}
	mime := media.Sniff(head[:n])
	if !slices.Contains(imageTypes, mime) {
		return "", fmt.Errorf("%w: an article image must be JPEG, PNG, GIF or WebP", ErrUnsupportedType)
	}
	return mime, nil
}
