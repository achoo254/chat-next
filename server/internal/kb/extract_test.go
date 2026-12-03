package kb

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	nsW   = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`
	nsR   = `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"`
	nsS   = `xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"`
	nsP   = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"`
	relNS = `http://schemas.openxmlformats.org/officeDocument/2006/relationships/`
)

// rels is a .rels part of (id, type, target) triples.
func rels(rs ...[3]string) string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`)
	for _, r := range rs {
		typ := r[1]
		if !strings.HasPrefix(typ, "http") {
			typ = relNS + typ
		}
		b.WriteString(`<Relationship Id="` + r[0] + `" Type="` + typ + `" Target="` + r[2] + `"/>`)
	}
	b.WriteString(`</Relationships>`)
	return b.String()
}

const coreProps = `<cp:coreProperties xmlns:cp="x" xmlns:dc="y"><dc:description>zcoreprop</dc:description></cp:coreProperties>`

// hiddenDOCX is a Word file whose visible words are zvisibledoc,
// zinsertedvis and zfootervis, with a word of each hidden kind.
func hiddenDOCX(t *testing.T) []byte {
	return zipOf(t,
		[2]string{"[Content_Types].xml", `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="d"/><Override PartName="/word/comments.xml" ContentType="c"/></Types>`},
		[2]string{"_rels/.rels", rels([3]string{"rId1", "officeDocument", "word/document.xml"},
			[3]string{"rId2", "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml"})},
		[2]string{"docProps/core.xml", coreProps},
		[2]string{"word/_rels/document.xml.rels", rels([3]string{"rId1", "comments", "comments.xml"}, [3]string{"rId2", "footer", "footer1.xml"},
			[3]string{"rId3", "package", "embeddings/inner.docx"})},
		[2]string{"word/document.xml", `<?xml version="1.0"?><w:document ` + nsW + ` ` + nsR + `><w:body>` +
			`<w:p><w:r><w:t>zvisibledoc</w:t></w:r>` +
			`<w:del w:id="1"><w:r><w:delText>zdeletedtext</w:delText></w:r></w:del>` +
			`<w:moveFrom w:id="2"><w:r><w:t>zmovedtext</w:t></w:r></w:moveFrom>` +
			`<w:ins w:id="3"><w:r><w:t>zinsertedvis</w:t></w:r></w:ins>` +
			`<w:r><w:rPr><w:vanish/></w:rPr><w:t>zvanishtext</w:t></w:r>` +
			`<w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>zshownvanish</w:t></w:r>` +
			`<w:commentRangeStart w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>` +
			`<w:r><w:object><o:OLEObject xmlns:o="urn:schemas-microsoft-com:office:office" r:id="rId3"/></w:object></w:r>` +
			`</w:p></w:body></w:document>`},
		[2]string{"word/comments.xml", `<w:comments ` + nsW + `><w:comment w:id="0"><w:p><w:r><w:t>zcommenttext</w:t></w:r></w:p></w:comment></w:comments>`},
		[2]string{"word/footer1.xml", `<w:ftr ` + nsW + `><w:p><w:r><w:t>zfootervis</w:t></w:r></w:p></w:ftr>`},
		[2]string{"word/embeddings/inner.docx", "zembeddedtext"},
	)
}

// hiddenXLSX is a workbook whose visible words are zvisiblecell and
// zinlinevis.
func hiddenXLSX(t *testing.T) []byte {
	return zipOf(t,
		[2]string{"[Content_Types].xml", `<Types/>`},
		[2]string{"_rels/.rels", rels([3]string{"rId1", "officeDocument", "xl/workbook.xml"})},
		[2]string{"xl/workbook.xml", `<workbook ` + nsS + ` ` + nsR + `><sheets>` +
			`<sheet name="Visible" sheetId="1" r:id="rId1"/><sheet name="zhiddensheetname" sheetId="2" state="hidden" r:id="rId2"/>` +
			`<sheet name="Very" sheetId="3" state="veryHidden" r:id="rId3"/></sheets>` +
			`<definedNames><definedName name="x">"zdefinedname"</definedName></definedNames></workbook>`},
		[2]string{"xl/_rels/workbook.xml.rels", rels([3]string{"rId1", "worksheet", "worksheets/sheet1.xml"}, [3]string{"rId2", "worksheet", "worksheets/sheet2.xml"},
			[3]string{"rId3", "worksheet", "worksheets/sheet3.xml"}, [3]string{"rId4", "sharedStrings", "sharedStrings.xml"})},
		[2]string{"xl/worksheets/sheet1.xml", `<worksheet ` + nsS + ` ` + nsR + `><cols><col min="3" max="3" hidden="1"/></cols><sheetData>` +
			`<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>` +
			`<row r="2" hidden="1"><c r="A2" t="s"><v>2</v></c></row>` +
			`<row r="3"><c r="A3" t="inlineStr"><is><t>zinlinevis</t></is></c><c r="B3"><f>SUM(zformulatext)</f><v>5</v></c></row>` +
			`</sheetData><legacyDrawing r:id="rId1"/></worksheet>`},
		[2]string{"xl/worksheets/_rels/sheet1.xml.rels", rels([3]string{"rId1", "vmlDrawing", "../drawings/vml1.vml"}, [3]string{"rId2", "comments", "../comments1.xml"})},
		[2]string{"xl/comments1.xml", `<comments ` + nsS + `><commentList><comment ref="A1"><text><t>zcellcomment</t></text></comment></commentList></comments>`},
		[2]string{"xl/drawings/vml1.vml", `<xml><v>zvmltext</v></xml>`},
		[2]string{"xl/worksheets/sheet2.xml", `<worksheet ` + nsS + `><sheetData><row r="1"><c r="A1" t="s"><v>3</v></c></row></sheetData></worksheet>`},
		[2]string{"xl/worksheets/sheet3.xml", `<worksheet ` + nsS + `><sheetData><row r="1"><c r="A1" t="s"><v>4</v></c></row></sheetData></worksheet>`},
		[2]string{"xl/sharedStrings.xml", `<sst ` + nsS + `><si><t>zvisiblecell</t></si><si><t>zhiddencolumn</t></si>` +
			`<si><t>zhiddenrow</t></si><si><t>zhiddensheet</t></si><si><r><t>zvery</t></r><r><t>hidden</t></r></si></sst>`},
	)
}

// hiddenPPTX is a presentation whose only visible word is zvisibleslide.
func hiddenPPTX(t *testing.T) []byte {
	shape := func(text, hidden string) string {
		return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"` + hidden + `/></p:nvSpPr><p:txBody><a:p><a:r><a:t>` + text + `</a:t></a:r></a:p></p:txBody></p:sp>`
	}
	return zipOf(t,
		[2]string{"[Content_Types].xml", `<Types/>`},
		[2]string{"_rels/.rels", rels([3]string{"rId1", "officeDocument", "ppt/presentation.xml"})},
		[2]string{"ppt/presentation.xml", `<p:presentation ` + nsP + ` ` + nsR + `><p:notesMasterIdLst><p:notesMasterId r:id="rId4"/></p:notesMasterIdLst>` +
			`<p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst></p:presentation>`},
		[2]string{"ppt/_rels/presentation.xml.rels", rels([3]string{"rId2", "slide", "slides/slide1.xml"}, [3]string{"rId3", "slide", "slides/slide2.xml"},
			[3]string{"rId4", "notesMaster", "notesMasters/notesMaster1.xml"})},
		[2]string{"ppt/slides/slide1.xml", `<p:sld ` + nsP + `><p:cSld><p:spTree>` + shape("zvisibleslide", "") + shape("zhiddenshape", ` hidden="1"`) +
			`</p:spTree></p:cSld></p:sld>`},
		[2]string{"ppt/slides/_rels/slide1.xml.rels", rels([3]string{"rId1", "notesSlide", "../notesSlides/notesSlide1.xml"},
			[3]string{"rId2", "comments", "../comments/comment1.xml"})},
		[2]string{"ppt/notesSlides/notesSlide1.xml", `<p:notes ` + nsP + `><a:t>zspeakernotes</a:t></p:notes>`},
		[2]string{"ppt/comments/comment1.xml", `<p:cmLst ` + nsP + `><p:cm><p:text>zslidecomment</p:text></p:cm></p:cmLst>`},
		[2]string{"ppt/notesMasters/notesMaster1.xml", `<p:notesMaster ` + nsP + `><a:t>znotesmaster</a:t></p:notesMaster>`},
		[2]string{"ppt/slides/slide2.xml", `<p:sld ` + nsP + ` show="0"><p:cSld><p:spTree>` + shape("zhiddenslide", "") + `</p:spTree></p:cSld></p:sld>`},
	)
}

// hiddenWords are the words of the files above that must never be in
// extracted text.
var hiddenWords = []string{
	"zcoreprop", "zdeletedtext", "zmovedtext", "zvanishtext", "zcommenttext", "zembeddedtext",
	"zhiddensheetname", "zdefinedname", "zhiddencolumn", "zhiddenrow", "zformulatext", "zcellcomment", "zvmltext",
	"zhiddensheet", "zvery", "zhiddenshape", "zspeakernotes", "zslidecomment", "znotesmaster", "zhiddenslide",
}

// everyText is what a parser that reads every part would get: the text
// and attribute values of every entry of the package, so whatever a later
// parser might read is covered.
func everyText(t *testing.T, pkg []byte) string {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(pkg), int64(len(pkg)))
	if err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, f := range zr.File {
		b.WriteString(" " + f.Name + " ")
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(rc)
		_ = rc.Close()
		b.Write(raw)
	}
	return b.String()
}

func sanitized(t *testing.T, kind FileKind, pkg []byte) (string, []string) {
	t.Helper()
	var out bytes.Buffer
	missing, err := sanitizeOffice(bytes.NewReader(pkg), int64(len(pkg)), kind, &out)
	if err != nil {
		t.Fatalf("%s: %v", kind, err)
	}
	return everyText(t, out.Bytes()), missing
}

// No hidden word of any kind is anywhere in the package the parser gets,
// not in a part, an attribute or a part name; the visible words are.
func TestSanitizeOfficeDropsHiddenContent(t *testing.T) {
	for _, c := range []struct {
		kind    FileKind
		file    []byte
		visible []string
		missing []string
	}{
		{KindDOCX, hiddenDOCX(t), []string{"zvisibledoc", "zinsertedvis", "zfootervis", "zshownvanish"}, []string{"package"}},
		{KindXLSX, hiddenXLSX(t), []string{"zvisiblecell", "zinlinevis"}, nil},
		{KindPPTX, hiddenPPTX(t), []string{"zvisibleslide"}, nil},
	} {
		text, missing := sanitized(t, c.kind, c.file)
		for _, w := range c.visible {
			if !strings.Contains(text, w) {
				t.Errorf("%s: visible %s lost", c.kind, w)
			}
		}
		for _, w := range hiddenWords {
			if strings.Contains(text, w) {
				t.Errorf("%s: hidden %s kept", c.kind, w)
			}
		}
		if !slices.Equal(missing, c.missing) {
			t.Errorf("%s: missing %v, want %v", c.kind, missing, c.missing)
		}
		// Each original holds hidden words: the test is not vacuous.
		orig := everyText(t, c.file)
		if !slices.ContainsFunc(hiddenWords, func(w string) bool { return strings.Contains(orig, w) }) {
			t.Fatalf("%s: the sample has no hidden content", c.kind)
		}
	}
}

// The line break most files have between the XML declaration and the root
// element does not come out as a character reference outside the root, which
// made Tika refuse the whole package ("Can't read content types part").
func TestSanitizeOfficeKeepsPartsWellFormed(t *testing.T) {
	const decl = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` + "\r\n"
	file := zipOf(t,
		[2]string{"[Content_Types].xml", decl + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`},
		[2]string{"_rels/.rels", decl + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`},
		[2]string{"word/document.xml", decl + `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>zvisible</w:t></w:r></w:p></w:body></w:document>` + "\n"},
	)
	var out bytes.Buffer
	if _, err := sanitizeOffice(bytes.NewReader(file), int64(len(file)), KindDOCX, &out); err != nil {
		t.Fatal(err)
	}
	zr, err := zip.NewReader(bytes.NewReader(out.Bytes()), int64(out.Len()))
	if err != nil {
		t.Fatal(err)
	}
	if len(zr.File) != 3 {
		t.Fatalf("%d parts kept, want 3", len(zr.File))
	}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		_ = rc.Close()
		body := string(b)
		if i := strings.Index(body, "?>"); strings.HasPrefix(body, "<?xml") && i >= 0 {
			body = body[i+2:]
		}
		if !strings.HasPrefix(body, "<") || strings.Contains(body[strings.LastIndex(body, ">")+1:], "&#") {
			t.Errorf("%s: text outside the root element: %q", f.Name, string(b))
		}
	}
}

func TestSanitizeOfficeRefusesUnsafeXML(t *testing.T) {
	dtd := zipOf(t,
		[2]string{"[Content_Types].xml", `<Types/>`},
		[2]string{"_rels/.rels", rels([3]string{"rId1", "officeDocument", "word/document.xml"})},
		[2]string{"word/document.xml", `<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><w:document ` + nsW + `>&e;</w:document>`},
	)
	if _, err := sanitizeOffice(bytes.NewReader(dtd), int64(len(dtd)), KindDOCX, io.Discard); !errors.Is(err, errOfficeUnreadable) {
		t.Fatalf("DTD: %v", err)
	}
	noMain := zipOf(t, [2]string{"[Content_Types].xml", `<Types/>`}, [2]string{"word/document.xml", `<w:document/>`})
	if _, err := sanitizeOffice(bytes.NewReader(noMain), int64(len(noMain)), KindDOCX, io.Discard); !errors.Is(err, errOfficeUnreadable) {
		t.Fatalf("no main part: %v", err)
	}
}

// fakeTika stands in for Tika: it answers /rmeta/text with every text of
// what it was sent (all of a package, as a parser reading everything
// would), and records the bytes.
type fakeTika struct {
	srv      *httptest.Server
	mode     atomic.Value // "", "500", "503", "422", "slow", "limit", "container"
	requests atomic.Int32
	mu       sync.Mutex
	got      [][]byte
}

func newFakeTika(t *testing.T) *fakeTika {
	ft := &fakeTika{}
	ft.mode.Store("")
	ft.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ft.requests.Add(1)
		body, _ := io.ReadAll(r.Body)
		ft.mu.Lock()
		ft.got = append(ft.got, body)
		ft.mu.Unlock()
		if r.Method != http.MethodPut || r.URL.Path != "/rmeta/text" || r.Header.Get("maxEmbeddedResources") != "0" {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		text := string(body)
		if bytes.HasPrefix(body, zipMagic) {
			text = xmlTexts(t, body)
		}
		meta := map[string]any{"X-TIKA:content": text}
		switch ft.mode.Load().(string) {
		case "500":
			http.Error(w, "java.lang.OutOfMemoryError while reading zsecretquoted", http.StatusInternalServerError)
			return
		case "503":
			http.Error(w, "busy", http.StatusServiceUnavailable)
			return
		case "422":
			http.Error(w, "org.apache.tika.exception.EncryptedDocumentException", http.StatusUnprocessableEntity)
			return
		case "slow":
			select {
			case <-r.Context().Done():
			case <-time.After(5 * time.Second):
			}
			return
		case "limit":
			meta["X-TIKA:EXCEPTION:write_limit_reached"] = "true"
		case "container":
			meta["X-TIKA:content"] = ""
			meta["X-TIKA:EXCEPTION:container_exception"] = "org.apache.tika.exception.TikaException: zsecretquoted"
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode([]map[string]any{meta})
	}))
	t.Cleanup(ft.srv.Close)
	return ft
}

// xmlTexts is every character data of every XML part of a package.
func xmlTexts(t *testing.T, pkg []byte) string {
	zr, err := zip.NewReader(bytes.NewReader(pkg), int64(len(pkg)))
	if err != nil {
		t.Error(err)
		return ""
	}
	var b strings.Builder
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			continue
		}
		dec := xml.NewDecoder(rc)
		for {
			tok, err := dec.Token()
			if err != nil {
				break
			}
			if cd, ok := tok.(xml.CharData); ok {
				b.WriteString(strings.TrimSpace(string(cd)) + " ")
			}
		}
		_ = rc.Close()
	}
	return b.String()
}

func (e *fileEnv) withTika(t *testing.T, timeout time.Duration) *fakeTika {
	ft := newFakeTika(t)
	if err := e.svc.EnableExtraction(ExtractConfig{TikaURL: ft.srv.URL, Timeout: timeout}); err != nil {
		t.Fatal(err)
	}
	return ft
}

func (e *fileEnv) extraction(fileID string) (state, status string, missing []string) {
	e.t.Helper()
	var st *string
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT state, status, missing FROM kb.extractions WHERE file_id = $1`, fileID).
		Scan(&state, &st, &missing); err != nil {
		e.t.Fatal(err)
	}
	if st != nil {
		status = *st
	}
	return state, status, missing
}

// A hidden word of an uploaded Office file is never in what Tika gets, the
// extracted text, the search index, the suggestions or what AI reads; the
// visible words are found, and the original downloads as it was.
func TestExtractedTextHasNoHiddenContent(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	ft := e.withTika(t, 5*time.Second)
	files := map[string][]byte{"a.docx": hiddenDOCX(t), "b.xlsx": hiddenXLSX(t), "c.pptx": hiddenPPTX(t)}
	var ids []string
	for name, data := range files {
		stored := e.mustUpload(me, name, data)
		ids = append(ids, stored.Document.ID)
		e.publish(stored.Document.ID)
		if worked, err := e.svc.ExtractNext(ctx); err != nil || !worked {
			t.Fatalf("%s: extract %t %v", name, worked, err)
		}
		state, status, missing := e.extraction(stored.File.ID)
		wantStatus := ExtractComplete
		if name == "a.docx" {
			wantStatus = ExtractPartial
		}
		if state != "done" || status != wantStatus {
			t.Fatalf("%s: %s %s %v", name, state, status, missing)
		}
		got, err := e.readFile(me, stored.File.ID)
		if err != nil || !bytes.Equal(got, data) {
			t.Fatalf("%s: the original changed (%v)", name, err)
		}
	}
	for _, w := range []string{"zvisibledoc", "zfootervis", "zvisiblecell", "zinlinevis", "zvisibleslide"} {
		if got := e.searchIDs(me, w, SearchAll); len(got) != 1 {
			t.Errorf("visible %s found %v", w, got)
		}
	}
	docs, err := e.svc.ForAI(ctx, me, AIPathMCP, ids)
	if err != nil || len(docs) != 3 {
		t.Fatalf("for AI: %d %v", len(docs), err)
	}
	aiText, _ := json.Marshal(docs)
	ft.mu.Lock()
	sent := ft.got
	ft.mu.Unlock()
	for _, w := range hiddenWords {
		if got := e.searchIDs(me, w, SearchAll); len(got) != 0 {
			t.Errorf("hidden %s found by search", w)
		}
		if strings.Contains(string(aiText), w) {
			t.Errorf("hidden %s reaches AI", w)
		}
		for _, body := range sent {
			if strings.Contains(everyText(t, body), w) {
				t.Errorf("hidden %s sent to Tika", w)
			}
		}
		if n := e.count(`SELECT count(*) FROM kb.suggest_words WHERE word = $1`, w); n != 0 {
			t.Errorf("hidden %s is a suggestion word", w)
		}
		if n := e.count(`SELECT count(*) FROM kb.extractions WHERE text LIKE '%' || $1 || '%'`, w); n != 0 {
			t.Errorf("hidden %s in the stored text", w)
		}
	}
	// A near miss of a hidden word is never corrected towards it.
	page, err := e.svc.Search(ctx, me, SearchRequest{Query: "zspeakernote", Scope: SearchAll})
	if err != nil || page.Suggestion != "" {
		t.Fatalf("suggestion %q %v", page.Suggestion, err)
	}
	doc, err := e.svc.GetDocument(ctx, me, ids[0])
	if err != nil || doc.File == nil || doc.File.Extraction == nil || doc.File.Extraction.State != "done" {
		t.Fatalf("extraction state not shown: %+v %v", doc.File, err)
	}
}

// Tika is not trusted: what it answers sets the status, a file that timed
// out or crashed it is never sent again on its own, a busy Tika is tried
// later, and the original stays downloadable whatever happens.
func TestExtractionStatuses(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	ft := e.withTika(t, 300*time.Millisecond)
	for _, c := range []struct {
		mode, status, state string
	}{
		{"500", ExtractParserCrashed, "failed"},
		{"slow", ExtractTimeout, "failed"},
		{"422", ExtractEncrypted, "failed"},
		{"limit", ExtractPartial, "done"},
		{"container", ExtractCorrupt, "failed"},
		{"503", ExtractUnavailable, "queued"},
	} {
		ft.mode.Store(c.mode)
		data := []byte("%PDF-1.7\n" + c.mode + " nội dung zpdfword")
		stored := e.mustUpload(me, c.mode+".pdf", data)
		if worked, err := e.svc.ExtractNext(ctx); err != nil || !worked {
			t.Fatalf("%s: %t %v", c.mode, worked, err)
		}
		state, status, _ := e.extraction(stored.File.ID)
		if state != c.state || status != c.status {
			t.Fatalf("%s: %s %s, want %s %s", c.mode, state, status, c.state, c.status)
		}
		if got, err := e.readFile(me, stored.File.ID); err != nil || !bytes.Equal(got, data) {
			t.Fatalf("%s: the original is not downloadable (%v)", c.mode, err)
		}
		// Nothing is sent again now: a failed file never, a busy one later.
		before := ft.requests.Load()
		if worked, err := e.svc.ExtractNext(ctx); err != nil || worked || ft.requests.Load() != before {
			t.Fatalf("%s: sent again (%t %v)", c.mode, worked, err)
		}
	}
	// What Tika says in an error may quote the file: it is kept nowhere.
	if n := e.count(`SELECT count(*) FROM kb.extractions WHERE text LIKE '%zsecretquoted%' OR array_to_string(missing, ' ') LIKE '%zsecretquoted%'`); n != 0 {
		t.Fatal("Tika's error text was kept")
	}
}

// A file the process had sent when it stopped is counted at the next start
// and, once it reached the bound, failed without being sent again.
func TestExtractionLeftRunning(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	ft := e.withTika(t, time.Second)
	stored := e.mustUpload(me, "x.md", []byte("# Tiêu đề\n\nzmdvisible <!-- zmdcomment -->"))
	e.exec(`UPDATE kb.extractions SET state = 'running', attempts = $2, started_at = $3 WHERE file_id = $1`,
		stored.File.ID, maxExtractAttempts, testClock.Add(-time.Hour))
	if worked, err := e.svc.ExtractNext(ctx); err != nil || worked {
		t.Fatalf("%t %v", worked, err)
	}
	if state, status, _ := e.extraction(stored.File.ID); state != "failed" || status != ExtractParserCrashed {
		t.Fatalf("%s %s", state, status)
	}
	if ft.requests.Load() != 0 {
		t.Fatal("a file that stopped the parser was sent again")
	}
	// Once: a stop below the bound is tried again. Markdown never goes to
	// Tika, and its HTML comments are not its text.
	e.exec(`UPDATE kb.extractions SET state = 'running', attempts = 1, started_at = $2 WHERE file_id = $1`, stored.File.ID, testClock.Add(-time.Hour))
	if worked, err := e.svc.ExtractNext(ctx); err != nil || !worked {
		t.Fatalf("%t %v", worked, err)
	}
	if got := e.searchIDs(me, "zmdvisible", SearchAll); len(got) != 1 {
		t.Fatal("the Markdown text is not found")
	}
	if got := e.searchIDs(me, "zmdcomment", SearchAll); len(got) != 0 {
		t.Fatal("an HTML comment was indexed")
	}
	if ft.requests.Load() != 0 {
		t.Fatal("Markdown was sent to Tika")
	}
}

func TestEnableExtractionOnlyLoopback(t *testing.T) {
	f := newFixture(t)
	for _, u := range []string{"http://example.com:9998", "https://127.0.0.1:9998", "http://10.0.0.1:9998", "http://127.0.0.1:9998/tika", "ftp://127.0.0.1"} {
		if err := f.svc.EnableExtraction(ExtractConfig{TikaURL: u}); err == nil {
			t.Errorf("%s accepted", u)
		}
	}
	if err := f.svc.EnableExtraction(ExtractConfig{TikaURL: "http://127.0.0.1:9998"}); err != nil {
		t.Fatal(err)
	}
}
