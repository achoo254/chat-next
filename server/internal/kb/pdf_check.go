package kb

import (
	"bytes"
	"compress/flate"
	"compress/zlib"
	"errors"
	"io"
	"regexp"
)

// Whether a stored PDF may be shown by the browser's own PDF viewer. A
// browser runs the JavaScript of a PDF and its actions that start by
// themselves, whatever the page around it allows; only a PDF in which none
// of them was found is shown. Any other PDF is offered as its text and a
// download.
const (
	// PDFSafe: no script, no action that starts by itself, no embedded
	// file, nothing left unread.
	PDFSafe = "safe"
	// PDFActive: the file holds one of them.
	PDFActive = "active"
	// PDFUnknown: part of the file could not be read (encrypted, a filter
	// or a compressed object this check does not decode, too much to
	// decompress), so it cannot be vouched for.
	PDFUnknown = "unknown"
)

// pdfInflateLimit bounds what is decompressed of one PDF, all streams
// together; past it the file is PDFUnknown. A variable so tests can lower it.
var pdfInflateLimit int64 = 256 << 20

// pdfLongNames mark a script, an action that runs or sends something, or an
// embedded file. They are looked for everywhere, inside the bytes of every
// stream too: long enough never to turn up by chance in binary data, and an
// object hidden where a sequential reading sees stream data is still found.
var pdfLongNames = map[string]bool{
	"JavaScript": true, "Launch": true, "SubmitForm": true, "ImportData": true,
	"RichMedia": true, "EmbeddedFile": true, "EmbeddedFiles": true, "GoToE": true,
}

// pdfShortNames are as telling but short enough to occur by chance in
// binary data: they count only in object syntax (outside stream data, and
// in the decompressed objects of an object stream). A script action always
// names /JavaScript too, which pdfLongNames finds anywhere.
var pdfShortNames = map[string]bool{"JS": true, "AA": true, "XFA": true}

// pdfOpaqueFilters are filters this check does not decode: what such a
// stream holds is unknown.
var pdfOpaqueFilters = map[string]bool{
	"LZWDecode": true, "LZW": true, "ASCII85Decode": true, "A85": true, "ASCIIHexDecode": true, "AHx": true,
	"RunLengthDecode": true, "RL": true, "Crypt": true,
}

// pdfImageFilters decode to pixels only: nothing in them is an object.
var pdfImageFilters = map[string]bool{
	"DCTDecode": true, "DCT": true, "JPXDecode": true, "CCITTFaxDecode": true, "CCF": true, "JBIG2Decode": true,
}

var pdfIndirectFilter = regexp.MustCompile(`/Filter\s*\d+\s+\d+\s+R`)

// pdfObjectHeader is the start of an object ("12 0 obj") as a token of its
// own: in the data of a stream it marks an object a viewer may still read
// there through the cross-reference table, so what follows it is read as
// object syntax.
var pdfObjectHeader = regexp.MustCompile(`(?:^|[\x00\t\n\f\r ])\d{1,10}[\x00\t\n\f\r ]+\d{1,5}[\x00\t\n\f\r ]+obj(?:$|[\x00\t\n\f\r <\[/(%])`)

// pdfHiddenObjectBytes bounds how much after a header in stream data is
// read as object syntax when no endobj closes it.
const pdfHiddenObjectBytes = 64 << 10

// checkPDF reads a whole PDF of size bytes and says whether it is
// PDFSafe, PDFActive or PDFUnknown. It never fails: a file it cannot read
// is PDFUnknown.
func checkPDF(r io.ReaderAt, size int64) string {
	if size <= 0 || size > MaxFileBytes {
		return PDFUnknown
	}
	data := make([]byte, size)
	if _, err := r.ReadAt(data, 0); err != nil && !errors.Is(err, io.EOF) {
		return PDFUnknown
	}
	return pdfVerdict(data)
}

func pdfVerdict(data []byte) string {
	p := &pdfScan{}
	p.file(data)
	switch {
	case p.active:
		return PDFActive
	case p.unknown:
		return PDFUnknown
	}
	return PDFSafe
}

type pdfScan struct {
	active, unknown bool
	inflated        int64
}

var (
	streamWord    = []byte("stream")
	endstreamWord = []byte("endstream")
	objWord       = []byte("obj")
	endobjWord    = []byte("endobj")
)

// file scans a PDF as written: its object syntax with every name, the data
// of its streams with the long names only, and each stream decoded where
// it can be.
func (p *pdfScan) file(data []byte) {
	i := 0
	for i < len(data) && !p.active {
		at := nextStreamWord(data, i)
		if at < 0 {
			p.names(data[i:], true)
			return
		}
		p.names(data[i:at], true)
		start := at + len(streamWord)
		if start < len(data) && data[start] == '\r' {
			start++
		}
		if start < len(data) && data[start] == '\n' {
			start++
		}
		end := len(data)
		if k := bytes.Index(data[start:], endstreamWord); k >= 0 {
			end = start + k
		}
		body := data[start:end]
		p.names(body, false)
		p.hiddenObjects(body)
		p.stream(dictBefore(data, at), body)
		i = end + len(endstreamWord)
	}
}

// hiddenObjects reads, as object syntax with every name, each object that
// starts inside the data of a stream: a stream declared shorter than the
// bytes up to endstream can hide an object with /AA there, which a
// sequential reading takes for stream data.
func (p *pdfScan) hiddenObjects(body []byte) {
	for _, loc := range pdfObjectHeader.FindAllIndex(body, -1) {
		obj := body[loc[1]-1:]
		if k := bytes.Index(obj, endobjWord); k >= 0 {
			obj = obj[:k]
		}
		p.names(obj[:min(len(obj), pdfHiddenObjectBytes)], true)
		if p.active {
			return
		}
	}
}

// nextStreamWord finds the keyword stream from i on: a token of its own
// (so not the end of endstream) followed by a line end.
func nextStreamWord(data []byte, i int) int {
	for {
		k := bytes.Index(data[i:], streamWord)
		if k < 0 {
			return -1
		}
		at := i + k
		after := at + len(streamWord)
		if (at == 0 || !pdfRegular(data[at-1])) && after < len(data) && (data[after] == '\r' || data[after] == '\n') {
			return at
		}
		i = at + 1
	}
}

// dictBefore is the text between the last obj keyword before a stream and
// the stream: the stream's dictionary (bounded, so a missing keyword does
// not make it the whole file).
func dictBefore(data []byte, at int) []byte {
	from := max(0, at-4096)
	window := data[from:at]
	if k := bytes.LastIndex(window, objWord); k >= 0 {
		return window[k+len(objWord):]
	}
	return window
}

// stream decodes a stream from what its dictionary names: an object stream
// that cannot be decoded is unknown, as is any stream behind a filter this
// check does not decode; Flate streams are decompressed and scanned.
func (p *pdfScan) stream(dict, body []byte) {
	names := map[string]bool{}
	for _, n := range pdfNamesIn(dict) {
		names[n.name] = true
	}
	objects := names["ObjStm"]
	if pdfIndirectFilter.Match(dict) {
		p.unknown = true
		return
	}
	flate, image := false, false
	for n := range names {
		switch {
		case pdfOpaqueFilters[n]:
			p.unknown = true
			return
		case n == "FlateDecode" || n == "Fl":
			flate = true
		case pdfImageFilters[n]:
			image = true
		}
	}
	switch {
	case flate && !image:
		if objects && names["Predictor"] {
			p.unknown = true
			return
		}
		out, ok := p.inflate(body)
		if !ok && objects {
			p.unknown = true
		}
		p.names(out, objects)
	case objects && !flate && !image:
		p.names(body, true)
	case objects:
		p.unknown = true
	}
}

// inflate decompresses a Flate stream (zlib, or raw deflate as some
// writers leave it) within what is left of pdfInflateLimit; ok is false
// when nothing came out. What came out before damage is kept: a viewer
// shows it too.
func (p *pdfScan) inflate(body []byte) (out []byte, ok bool) {
	left := pdfInflateLimit - p.inflated
	var rd io.ReadCloser
	if zr, err := zlib.NewReader(bytes.NewReader(body)); err == nil {
		rd = zr
	} else {
		rd = flate.NewReader(bytes.NewReader(body))
	}
	defer func() { _ = rd.Close() }()
	var buf bytes.Buffer
	n, err := io.Copy(&buf, io.LimitReader(rd, left+1))
	p.inflated += n
	if n > left {
		p.unknown = true
		return nil, false
	}
	return buf.Bytes(), n > 0 || err == nil
}

// names marks the scan by the names found in b: every name of
// pdfLongNames, and in object syntax those of pdfShortNames too. An
// OpenAction counts unless an explicit destination (an array) follows it;
// an Encrypt entry makes the file unknown (its strings and streams are
// encrypted).
func (p *pdfScan) names(b []byte, syntax bool) {
	for _, n := range pdfNamesIn(b) {
		switch {
		case pdfLongNames[n.name]:
			p.active = true
		case syntax && pdfShortNames[n.name]:
			p.active = true
		case n.name == "OpenAction":
			if next := skipPDFSpace(b, n.end); next >= len(b) || b[next] != '[' {
				p.active = true
			}
		case n.name == "Encrypt":
			p.unknown = true
		}
		if p.active {
			return
		}
	}
}

type pdfName struct {
	name string
	end  int
}

// pdfNamesIn lists the names in b (/Name, with #xx escapes decoded) and
// where each ends.
func pdfNamesIn(b []byte) []pdfName {
	var out []pdfName
	for i := 0; i < len(b); i++ {
		if b[i] != '/' {
			continue
		}
		j := i + 1
		for j < len(b) && pdfRegular(b[j]) {
			j++
		}
		if j > i+1 {
			out = append(out, pdfName{name: decodePDFName(b[i+1 : j]), end: j})
		}
		i = j - 1
	}
	return out
}

// decodePDFName decodes the #xx escapes of a name; a malformed escape stays
// as written.
func decodePDFName(raw []byte) string {
	if !bytes.ContainsRune(raw, '#') {
		return string(raw)
	}
	out := make([]byte, 0, len(raw))
	for i := 0; i < len(raw); i++ {
		if raw[i] == '#' && i+2 < len(raw) {
			if hi, lo := unhex(raw[i+1]), unhex(raw[i+2]); hi >= 0 && lo >= 0 {
				out = append(out, byte(hi<<4|lo))
				i += 2
				continue
			}
		}
		out = append(out, raw[i])
	}
	return string(out)
}

func unhex(c byte) int {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0')
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10
	case c >= 'A' && c <= 'F':
		return int(c-'A') + 10
	}
	return -1
}

// pdfRegular is a character that is neither white space nor a delimiter.
func pdfRegular(c byte) bool {
	switch c {
	case 0, '\t', '\n', '\f', '\r', ' ', '(', ')', '<', '>', '[', ']', '{', '}', '/', '%':
		return false
	}
	return true
}

// skipPDFSpace skips white space and comments from i.
func skipPDFSpace(b []byte, i int) int {
	for i < len(b) {
		switch b[i] {
		case 0, '\t', '\n', '\f', '\r', ' ':
			i++
		case '%':
			for i < len(b) && b[i] != '\n' && b[i] != '\r' {
				i++
			}
		default:
			return i
		}
	}
	return i
}

// pdfCheckOf is the check stored with a new file: set for a PDF only.
func pdfCheckOf(mime string, sp *spooled) *string {
	if mime != mimeOf[KindPDF] {
		return nil
	}
	v := checkPDF(sp.file, sp.size)
	return &v
}
