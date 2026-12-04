package kb

import (
	"bytes"
	"compress/zlib"
	"crypto/rand"
	"fmt"
	"testing"
)

func pdfOf(objects ...string) []byte {
	var b bytes.Buffer
	b.WriteString("%PDF-1.7\n")
	for i, o := range objects {
		fmt.Fprintf(&b, "%d 0 obj\n%s\nendobj\n", i+1, o)
	}
	b.WriteString("trailer\n<< /Root 1 0 R >>\n%%EOF\n")
	return b.Bytes()
}

func streamObj(dict string, body []byte) string {
	return dict + "\nstream\n" + string(body) + "\nendstream"
}

func deflated(t *testing.T, s string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := zlib.NewWriter(&b)
	if _, err := w.Write([]byte(s)); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// A PDF is shown by the browser only when nothing in it runs or starts by
// itself, wherever it hides: escaped names, compressed object streams, the
// data of another stream. What cannot be read is never vouched for.
func TestCheckPDF(t *testing.T) {
	catalog := "<< /Type /Catalog /Pages 2 0 R >>"
	pages := "<< /Type /Pages /Kids [] /Count 0 >>"
	js := "<< /Type /Catalog /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>"
	noise := make([]byte, 4096)
	if _, err := rand.Read(noise); err != nil {
		t.Fatal(err)
	}
	// Binary data holding short names by chance is no script.
	noise = append(noise, []byte(" /AA /JS /XFA ")...)
	cases := []struct {
		name string
		data []byte
		want string
	}{
		{"plain", pdfOf(catalog, pages), PDFSafe},
		{"open action script", pdfOf(js, pages), PDFActive},
		{"open action destination", pdfOf("<< /Type /Catalog /OpenAction [3 0 R /Fit] >>", pages), PDFSafe},
		{"open action by reference", pdfOf("<< /Type /Catalog /OpenAction 3 0 R >>", pages), PDFActive},
		{"escaped name", pdfOf("<< /S /J#61vaScript /J#53 (x) >>"), PDFActive},
		{"page additional actions", pdfOf(catalog, "<< /Type /Page /AA << /O 5 0 R >> >>"), PDFActive},
		{"launch", pdfOf("<< /S /Launch /F (calc.exe) >>"), PDFActive},
		{"submit form", pdfOf("<< /S /SubmitForm /F (https://example.invalid) >>"), PDFActive},
		{"embedded file", pdfOf("<< /Type /EmbeddedFile >>"), PDFActive},
		{"xfa form", pdfOf("<< /Fields [] /XFA 9 0 R >>"), PDFActive},
		{"script in object stream", pdfOf(catalog, streamObj("<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode >>", deflated(t, "5 0 "+js))), PDFActive},
		{"short name in object stream", pdfOf(catalog, streamObj("<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode >>", deflated(t, "5 0 << /AA << >> >>"))), PDFActive},
		{"uncompressed object stream", pdfOf(catalog, streamObj("<< /Type /ObjStm /N 1 /First 4 >>", []byte("5 0 << /AA 6 0 R >>"))), PDFActive},
		{"script in a content stream", pdfOf(catalog, streamObj("<< /Filter /FlateDecode >>", deflated(t, "<< /S /JavaScript >>"))), PDFActive},
		{"object hidden in stream data", pdfOf(catalog, streamObj("<< /Length 99 >>", []byte("9 0 obj << /S /JavaScript >> endobj"))), PDFActive},
		{"additional actions hidden in stream data", pdfOf(catalog, streamObj("<< /Length 4 >>",
			[]byte("q Q\n9 0 obj\n<< /Type /Page /AA << /O << /S /URI /URI (https://example.invalid) >> >> >>\nendobj"))), PDFActive},
		{"object hidden after compressed data", pdfOf(catalog, streamObj("<< /Length 20 /Filter /FlateDecode >>",
			append(deflated(t, "BT ET"), []byte("\n9 0 obj<</AA<</O 10 0 R>>>>endobj")...))), PDFActive},
		{"binary stream with short names", pdfOf(catalog, streamObj("<< /Subtype /Image /Filter /DCTDecode >>", noise)), PDFSafe},
		{"compressed content", pdfOf(catalog, streamObj("<< /Filter /FlateDecode >>", deflated(t, "BT /F1 12 Tf (Xin chao) Tj ET"))), PDFSafe},
		{"encrypted", pdfOf(catalog, "<< /Encrypt 9 0 R >>"), PDFUnknown},
		{"opaque filter", pdfOf(catalog, streamObj("<< /Filter /LZWDecode >>", []byte("x"))), PDFUnknown},
		{"indirect filter", pdfOf(catalog, streamObj("<< /Filter 7 0 R >>", []byte("x"))), PDFUnknown},
		{"object stream not deflated", pdfOf(catalog, streamObj("<< /Type /ObjStm /Filter /FlateDecode >>", []byte("not zlib"))), PDFUnknown},
		{"object stream with predictor", pdfOf(catalog, streamObj("<< /Type /ObjStm /Filter /FlateDecode /DecodeParms << /Predictor 12 >> >>", deflated(t, "x"))), PDFUnknown},
		{"object stream of images", pdfOf(catalog, streamObj("<< /Type /ObjStm /Filter /DCTDecode >>", []byte("x"))), PDFUnknown},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := checkPDF(bytes.NewReader(c.data), int64(len(c.data))); got != c.want {
				t.Fatalf("checkPDF = %s, want %s", got, c.want)
			}
		})
	}
}

// Decompression is bounded: a stream that inflates past the limit leaves
// the file unknown.
func TestCheckPDFInflateBound(t *testing.T) {
	old := pdfInflateLimit
	pdfInflateLimit = 1 << 10
	t.Cleanup(func() { pdfInflateLimit = old })
	data := pdfOf("<< /Type /Catalog >>", streamObj("<< /Filter /FlateDecode >>", deflated(t, string(bytes.Repeat([]byte("a"), 4<<10)))))
	if got := checkPDF(bytes.NewReader(data), int64(len(data))); got != PDFUnknown {
		t.Fatalf("checkPDF = %s, want %s", got, PDFUnknown)
	}
}

// No input makes the check fail, hang or vouch for an object it has not
// read: a script object written after anything at all is always found.
func FuzzCheckPDF(f *testing.F) {
	old := pdfInflateLimit
	pdfInflateLimit = 1 << 20
	f.Cleanup(func() { pdfInflateLimit = old })
	catalog := "<< /Type /Catalog /Pages 2 0 R >>"
	f.Add(pdfOf(catalog, "<< /Type /Pages /Kids [] /Count 0 >>"))
	f.Add(pdfOf(catalog, streamObj("<< /Length 4 >>", []byte("q Q\n9 0 obj << /AA << >> >> endobj"))))
	f.Add(pdfOf(catalog, streamObj("<< /Type /ObjStm /N 1 /First 4 >>", []byte("5 0 << /AA 6 0 R >>"))))
	f.Add(pdfOf(catalog, streamObj("<< /Filter /FlateDecode >>", []byte("x\x9c\x00"))))
	f.Add([]byte("%PDF-1.7\nstream\n"))
	f.Add([]byte("1 0 obj /Encrypt endobj stream\r\nendstream"))
	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) > 1<<20 {
			return
		}
		switch v := pdfVerdict(data); v {
		case PDFSafe, PDFActive, PDFUnknown:
		default:
			t.Fatalf("verdict %q", v)
		}
		withScript := append(append([]byte{}, data...), "\n99 0 obj << /S /JavaScript >> endobj\n"...)
		if v := pdfVerdict(withScript); v != PDFActive {
			t.Fatalf("a script written after %q gives %s, want %s", data, v, PDFActive)
		}
	})
}
