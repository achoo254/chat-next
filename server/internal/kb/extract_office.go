package kb

import (
	"archive/zip"
	"bufio"
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"path"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// Hidden content of an Office file never reaches its extracted text:
// comments, speaker notes, hidden sheets, rows, columns, slides and shapes,
// text hidden by its formatting, and text deleted while changes were
// tracked. The server rewrites the package before the parser sees it, from
// the package's own structure, so what the parser (and any later version
// of it) can read is only what the file shows:
//
//   - Only parts reachable from the main document through relationships of
//     a known visible kind are kept; comments, notes, people, revisions,
//     document properties and the like are dropped, and so is every part of
//     a kind the server cannot tell is visible (embedded files, controls,
//     pivot caches...), which marks the text partial and names what is
//     missing.
//   - An element that points (r:id and the like) at a dropped part is
//     dropped with it: the sheet of a hidden sheet, the slide id of a hidden
//     slide, a comment's drawing.
//   - Inside the kept parts, deleted and moved-away text, comment marks,
//     runs formatted as hidden, hidden shapes, hidden rows and the cells of
//     hidden columns, formulas and defined names are dropped. Shared
//     strings no kept cell uses are emptied (their numbering stays).
//
// The original file is kept as it was; only the extracted text is filtered.

// errOfficeUnreadable is a package the rewrite cannot read (a DTD, broken
// XML, a missing main part): the file's text is not extracted.
var errOfficeUnreadable = errors.New("kb: the Office file cannot be read safely")

const (
	relsNS       = "relationships"
	ctypesPart   = "[Content_Types].xml"
	rootRelsPart = "_rels/.rels"
	// maxXMLDepth bounds nesting; real documents stay far below it.
	maxXMLDepth = 512
	// maxBufferedTokens bounds one buffered run, cell or shape.
	maxBufferedTokens = 200_000
)

// keptRelations are the relationship kinds (the last segment of the type)
// whose parts are visible content, or what visible content needs.
var keptRelations = []string{
	"officeDocument", "styles", "stylesWithEffects", "numbering", "settings", "webSettings", "fontTable", "theme",
	"themeOverride", "header", "footer", "footnotes", "endnotes", "image", "hyperlink", "font",
	"worksheet", "chartsheet", "sharedStrings", "drawing", "chart", "chartUserShapes", "chartStyle", "chartColorStyle", "table",
	"slide", "slideLayout", "slideMaster", "presProps", "viewProps", "tableStyles",
	"diagramData", "diagramLayout", "diagramQuickStyle", "diagramColors", "diagramDrawing", "media", "video", "audio",
}

// hiddenRelations are kinds dropped because they are hidden or not content
// at all; dropping them loses nothing the file shows.
var hiddenRelations = []string{
	"comments", "commentAuthors", "authors", "notesSlide", "notesMaster", "handoutMaster", "people", "person", "persons",
	"threadedComment", "threadedComments", "commentsExtended", "commentsIds", "commentsExtensible", "documentTasks",
	"glossaryDocument", "customXml", "customXmlProps", "core-properties", "extended-properties", "custom-properties",
	"thumbnail", "vmlDrawing", "calcChain", "printerSettings", "revisionHeaders", "revisionLog", "usernames",
	"externalLink", "connections", "queryTable", "keyMapCustomizations", "attachedTemplate", "customData", "tags",
	"webextension", "webextensiontaskpanes", "taskpanes", "classificationlabels", "sheetMetadata", "volatileDependencies",
}

// rel is one relationship of a part.
type rel struct {
	id, kind, target string
	external         bool
}

// officePackage is an Office file being rewritten.
type officePackage struct {
	kind  FileKind
	files map[string]*zip.File
	order []string
	// kept parts and, for each, the ids of its relationships to dropped
	// parts.
	kept      map[string]bool
	droppedID map[string]map[string]bool
	missing   []string
	// hiddenSheets are the relationship ids of the workbook's hidden sheets.
	hiddenSheets map[string]bool
	// sharedRefs are the shared strings kept cells use.
	sharedRefs map[int]bool
}

// sanitizeOffice writes to w the package of kind read from r with only its
// visible content, and returns what could not be told visible (empty when
// nothing was left out but hidden content).
func sanitizeOffice(r io.ReaderAt, size int64, kind FileKind, w io.Writer) ([]string, error) {
	zr, err := zip.NewReader(r, size)
	if err != nil {
		return nil, errOfficeUnreadable
	}
	if len(zr.File) > maxZipEntries {
		return nil, fmt.Errorf("%w: %d parts", ErrUnsafeArchive, len(zr.File))
	}
	p := &officePackage{kind: kind, files: map[string]*zip.File{}, kept: map[string]bool{}, droppedID: map[string]map[string]bool{},
		hiddenSheets: map[string]bool{}, sharedRefs: map[int]bool{}}
	for _, f := range zr.File {
		name := strings.TrimPrefix(f.Name, "/")
		if _, dup := p.files[name]; dup {
			return nil, errOfficeUnreadable
		}
		p.files[name] = f
		p.order = append(p.order, name)
	}
	if err := p.walk(); err != nil {
		return nil, err
	}
	zw := zip.NewWriter(w)
	// The shared strings go last: they depend on the cells kept.
	names := slices.Clone(p.order)
	sort.SliceStable(names, func(i, j int) bool {
		return !p.isSharedStrings(names[i]) && p.isSharedStrings(names[j])
	})
	for _, name := range names {
		if !p.kept[name] && name != ctypesPart && !p.isRels(name) {
			continue
		}
		if p.isRels(name) && !p.kept[relsOwner(name)] && name != rootRelsPart {
			continue
		}
		if err := p.copyPart(zw, name); err != nil {
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, fmt.Errorf("kb: write Office file: %w", err)
	}
	slices.Sort(p.missing)
	return slices.Compact(p.missing), nil
}

func (p *officePackage) isRels(name string) bool {
	return strings.HasSuffix(name, ".rels") && path.Base(path.Dir(name)) == "_rels"
}

func (p *officePackage) isSharedStrings(name string) bool {
	return p.kind == KindXLSX && strings.HasSuffix(name, "sharedStrings.xml")
}

// relsOwner is the part a .rels part belongs to ("" for the package).
func relsOwner(relsName string) string {
	dir := path.Dir(path.Dir(relsName))
	base := strings.TrimSuffix(path.Base(relsName), ".rels")
	if dir == "." {
		return base
	}
	return dir + "/" + base
}

// relsOf is the .rels part of part ("" names the package).
func relsOf(part string) string {
	if part == "" {
		return rootRelsPart
	}
	return path.Dir(part) + "/_rels/" + path.Base(part) + ".rels"
}

func (p *officePackage) read(name string, limit int64) ([]byte, error) {
	f := p.files[name]
	if f == nil {
		return nil, nil
	}
	rc, err := f.Open()
	if err != nil {
		return nil, errOfficeUnreadable
	}
	defer func() { _ = rc.Close() }()
	b, err := io.ReadAll(io.LimitReader(rc, limit+1))
	if err != nil {
		return nil, errOfficeUnreadable
	}
	if int64(len(b)) > limit {
		return nil, fmt.Errorf("%w: a part is too large", ErrUnsafeArchive)
	}
	return b, nil
}

// rels reads the relationships of part, targets resolved to part names.
func (p *officePackage) rels(part string) ([]rel, error) {
	b, err := p.read(relsOf(part), 16<<20)
	if err != nil || b == nil {
		return nil, err
	}
	var doc struct {
		Rels []struct {
			ID     string `xml:"Id,attr"`
			Type   string `xml:"Type,attr"`
			Target string `xml:"Target,attr"`
			Mode   string `xml:"TargetMode,attr"`
		} `xml:"Relationship"`
	}
	if err := strictUnmarshal(b, &doc); err != nil {
		return nil, err
	}
	out := make([]rel, 0, len(doc.Rels))
	for _, r := range doc.Rels {
		x := rel{id: r.ID, kind: path.Base(r.Type), external: strings.EqualFold(r.Mode, "External")}
		if !x.external {
			x.target = resolveTarget(part, r.Target)
		}
		out = append(out, x)
	}
	return out, nil
}

// resolveTarget is the part name of a relationship target of part.
func resolveTarget(part, target string) string {
	if i := strings.IndexAny(target, "#?"); i >= 0 {
		target = target[:i]
	}
	if strings.HasPrefix(target, "/") {
		return strings.TrimPrefix(path.Clean(target), "/")
	}
	return strings.TrimPrefix(path.Clean(path.Join(path.Dir(part), target)), "/")
}

// strictUnmarshal decodes XML, refusing a DTD (entities could expand or
// reach outside).
func strictUnmarshal(b []byte, v any) error {
	if bytes.Contains(b, []byte("<!DOCTYPE")) || bytes.Contains(b, []byte("<!ENTITY")) {
		return errOfficeUnreadable
	}
	if err := xml.Unmarshal(b, v); err != nil {
		return errOfficeUnreadable
	}
	return nil
}

// walk decides the kept parts: those reachable from the package's main
// document through relationships of kept kinds, minus hidden sheets and
// slides.
func (p *officePackage) walk() error {
	if p.files[ctypesPart] == nil {
		return errOfficeUnreadable
	}
	roots, err := p.rels("")
	if err != nil {
		return err
	}
	main := ""
	for _, r := range roots {
		if r.kind == "officeDocument" && !r.external {
			main = r.target
		}
	}
	if main == "" || p.files[main] == nil {
		return errOfficeUnreadable
	}
	p.droppedID[""] = map[string]bool{}
	for _, r := range roots {
		if r.target != main {
			p.droppedID[""][r.id] = true
		}
	}
	if p.kind == KindXLSX {
		if err := p.readWorkbook(main); err != nil {
			return err
		}
	}
	queue := []string{main}
	p.kept[main] = true
	for len(queue) > 0 {
		part := queue[0]
		queue = queue[1:]
		rs, err := p.rels(part)
		if err != nil {
			return err
		}
		dropped := map[string]bool{}
		for _, r := range rs {
			if r.external {
				continue
			}
			keep, err := p.keepTarget(part, main, r)
			if err != nil {
				return err
			}
			if !keep {
				dropped[r.id] = true
				continue
			}
			if !p.kept[r.target] && p.files[r.target] != nil {
				p.kept[r.target] = true
				queue = append(queue, r.target)
			}
		}
		p.droppedID[part] = dropped
	}
	// A part reached through one kept relationship and named by a dropped
	// one elsewhere stays kept; the pointer that was dropped goes alone.
	return nil
}

// keepTarget decides one relationship of part.
func (p *officePackage) keepTarget(part, main string, r rel) (bool, error) {
	switch {
	case slices.Contains(hiddenRelations, r.kind):
		return false, nil
	case !slices.Contains(keptRelations, r.kind):
		p.missing = append(p.missing, r.kind)
		return false, nil
	case p.files[r.target] == nil:
		return false, nil
	case p.kind == KindXLSX && part == main && (r.kind == "worksheet" || r.kind == "chartsheet") && p.hiddenSheets[r.id]:
		return false, nil
	case p.kind == KindPPTX && r.kind == "slide":
		hidden, err := p.hiddenSlide(r.target)
		return !hidden, err
	}
	return true, nil
}

// readWorkbook notes the hidden sheets of the workbook.
func (p *officePackage) readWorkbook(main string) error {
	b, err := p.read(main, 64<<20)
	if err != nil {
		return err
	}
	var wb struct {
		Sheets []struct {
			State string     `xml:"state,attr"`
			Attrs []xml.Attr `xml:",any,attr"`
		} `xml:"sheets>sheet"`
	}
	if err := strictUnmarshal(b, &wb); err != nil {
		return err
	}
	for _, s := range wb.Sheets {
		id := ""
		for _, a := range s.Attrs {
			if a.Name.Local == "id" && strings.Contains(a.Name.Space, relsNS) {
				id = a.Value
			}
		}
		if id == "" {
			return errOfficeUnreadable
		}
		if s.State != "" && s.State != "visible" {
			p.hiddenSheets[id] = true
		}
	}
	return nil
}

// hiddenSlide reports whether the slide part is hidden (show="0").
func (p *officePackage) hiddenSlide(part string) (bool, error) {
	f := p.files[part]
	if f == nil {
		return true, nil
	}
	rc, err := f.Open()
	if err != nil {
		return false, errOfficeUnreadable
	}
	defer func() { _ = rc.Close() }()
	dec := xml.NewDecoder(io.LimitReader(rc, 64<<20))
	for {
		tok, err := dec.RawToken()
		if err != nil {
			return false, errOfficeUnreadable
		}
		switch t := tok.(type) {
		case xml.Directive:
			return false, errOfficeUnreadable
		case xml.StartElement:
			for _, a := range t.Attr {
				if a.Name.Local == "show" && a.Name.Space == "" {
					return falsy(a.Value), nil
				}
			}
			return false, nil
		}
	}
}

// falsy is an XML boolean that says no.
func falsy(v string) bool { return v == "0" || v == "false" || v == "off" }

// truthy is an XML boolean that says yes; an on/off element without a
// value is on.
func truthy(v string) bool { return v == "" || v == "1" || v == "true" || v == "on" }

// copyPart writes part name to zw, rewritten when it is XML.
func (p *officePackage) copyPart(zw *zip.Writer, name string) error {
	f := p.files[name]
	out, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Deflate, Modified: f.Modified})
	if err != nil {
		return fmt.Errorf("kb: write Office file: %w", err)
	}
	rc, err := f.Open()
	if err != nil {
		return errOfficeUnreadable
	}
	defer func() { _ = rc.Close() }()
	in := io.LimitReader(rc, maxUnpackedBytes)
	ext := strings.ToLower(path.Ext(name))
	if ext != ".xml" && ext != ".rels" && ext != ".vml" {
		if _, err := io.Copy(out, in); err != nil {
			return errOfficeUnreadable
		}
		return nil
	}
	bw := bufio.NewWriter(out)
	flt := p.filterFor(name)
	if err := flt.run(xml.NewDecoder(in), bw); err != nil {
		return err
	}
	if err := bw.Flush(); err != nil {
		return fmt.Errorf("kb: write Office file: %w", err)
	}
	return nil
}

// filterFor returns the rewrite of one XML part.
func (p *officePackage) filterFor(name string) *xmlFilter {
	f := &xmlFilter{}
	switch {
	case name == ctypesPart:
		f.drop = func(e xml.StartElement, _ *nsStack) bool {
			if e.Name.Local != "Override" {
				return false
			}
			pn := strings.TrimPrefix(attr(e, "", "PartName"), "/")
			return !p.kept[pn]
		}
		return f
	case p.isRels(name):
		owner := relsOwner(name)
		if name == rootRelsPart {
			owner = ""
		}
		dropped := p.droppedID[owner]
		f.drop = func(e xml.StartElement, _ *nsStack) bool {
			return e.Name.Local == "Relationship" && dropped[attr(e, "", "Id")]
		}
		return f
	}
	dropped := p.droppedID[name]
	pointsAtDropped := func(e xml.StartElement, ns *nsStack) bool {
		for _, a := range e.Attr {
			if a.Name.Space != "" && a.Name.Space != "xmlns" && strings.Contains(ns.uri(a.Name.Space), relsNS) && dropped[a.Value] {
				return true
			}
		}
		return false
	}
	switch p.kind {
	case KindDOCX:
		f.drop = func(e xml.StartElement, ns *nsStack) bool {
			if pointsAtDropped(e, ns) {
				return true
			}
			if !ns.in(e.Name.Space, "wordprocessingml") {
				return false
			}
			switch e.Name.Local {
			case "del", "moveFrom", "delText", "delInstrText", "commentRangeStart", "commentRangeEnd", "commentReference",
				"annotationRef":
				return true
			}
			return false
		}
		f.buffer = func(e xml.StartElement, ns *nsStack) bool {
			return (e.Name.Local == "r" && ns.in(e.Name.Space, "wordprocessingml")) || (e.Name.Local == "drawing" && ns.in(e.Name.Space, "wordprocessingml"))
		}
		f.hidden = func(toks []xml.Token, ns *nsStack) bool { return hiddenRun(toks, ns) || hiddenShape(toks) }
	case KindPPTX:
		f.drop = pointsAtDropped
		f.buffer = func(e xml.StartElement, _ *nsStack) bool { return isShape(e.Name.Local) }
		f.hidden = func(toks []xml.Token, _ *nsStack) bool { return hiddenShape(toks) }
	case KindXLSX:
		p.xlsxFilter(name, f, pointsAtDropped)
	}
	return f
}

func isShape(local string) bool {
	switch local {
	case "sp", "pic", "graphicFrame", "grpSp", "cxnSp", "contentPart":
		return true
	}
	return false
}

// xlsxFilter sets the rewrite of a part of a workbook.
func (p *officePackage) xlsxFilter(name string, f *xmlFilter, pointsAtDropped func(xml.StartElement, *nsStack) bool) {
	switch {
	case p.isSharedStrings(name):
		index := -1
		f.drop = func(e xml.StartElement, _ *nsStack) bool {
			if e.Name.Local != "si" {
				return false
			}
			index++
			return !p.sharedRefs[index]
		}
		// An emptied string keeps its place, so the numbering stays.
		f.replace = func(e xml.StartElement) []xml.Token {
			t := xml.Name{Space: e.Name.Space, Local: "t"}
			return []xml.Token{e, xml.StartElement{Name: t}, xml.EndElement{Name: t}, xml.EndElement{Name: e.Name}}
		}
	case strings.Contains(name, "worksheets/"):
		var hiddenCols [][2]int
		f.drop = func(e xml.StartElement, ns *nsStack) bool {
			if pointsAtDropped(e, ns) {
				return true
			}
			switch e.Name.Local {
			case "col":
				if v := attr(e, "", "hidden"); v != "" && truthy(v) {
					lo, err1 := strconv.Atoi(attr(e, "", "min"))
					hi, err2 := strconv.Atoi(attr(e, "", "max"))
					if err1 != nil || err2 != nil {
						// Which columns cannot be told: none is trusted.
						lo, hi = 1, 1<<14
					}
					hiddenCols = append(hiddenCols, [2]int{lo, hi})
				}
			case "row":
				return truthy(attrOr(e, "", "hidden", "0"))
			case "f", "legacyDrawing", "legacyDrawingHF", "oleObjects", "controls":
				return true
			}
			return false
		}
		f.buffer = func(e xml.StartElement, _ *nsStack) bool { return e.Name.Local == "c" }
		f.hidden = func(toks []xml.Token, _ *nsStack) bool {
			c := toks[0].(xml.StartElement)
			if len(hiddenCols) > 0 {
				col, ok := cellColumn(attr(c, "", "r"))
				if !ok {
					return true
				}
				for _, h := range hiddenCols {
					if col >= h[0] && col <= h[1] {
						return true
					}
				}
			}
			if attr(c, "", "t") == "s" {
				if i, ok := cellValue(toks); ok {
					p.sharedRefs[i] = true
				}
			}
			return false
		}
	case name == p.mainWorkbook():
		f.drop = func(e xml.StartElement, ns *nsStack) bool {
			return pointsAtDropped(e, ns) || e.Name.Local == "definedNames"
		}
	default:
		f.drop = pointsAtDropped
		f.buffer = func(e xml.StartElement, _ *nsStack) bool { return isShape(e.Name.Local) }
		f.hidden = func(toks []xml.Token, _ *nsStack) bool { return hiddenShape(toks) }
	}
}

func (p *officePackage) mainWorkbook() string {
	for name := range p.kept {
		if strings.HasSuffix(name, "workbook.xml") {
			return name
		}
	}
	return ""
}

// cellColumn is the column number of a cell reference such as "AB12".
func cellColumn(ref string) (int, bool) {
	col := 0
	i := 0
	for ; i < len(ref) && ref[i] >= 'A' && ref[i] <= 'Z'; i++ {
		col = col*26 + int(ref[i]-'A'+1)
	}
	return col, i > 0 && i < len(ref) && col <= 1<<14
}

// cellValue is the shared string index a buffered cell holds.
func cellValue(toks []xml.Token) (int, bool) {
	inV := false
	var text strings.Builder
	for _, t := range toks {
		switch x := t.(type) {
		case xml.StartElement:
			inV = x.Name.Local == "v"
		case xml.EndElement:
			inV = false
		case xml.CharData:
			if inV {
				text.Write(x)
			}
		}
	}
	i, err := strconv.Atoi(strings.TrimSpace(text.String()))
	return i, err == nil && i >= 0
}

// hiddenRun reports whether a buffered run (w:r) is formatted as hidden:
// w:vanish or w:specVanish in its own properties.
func hiddenRun(toks []xml.Token, ns *nsStack) bool {
	depth := 0
	inProps := false
	for _, t := range toks {
		switch x := t.(type) {
		case xml.StartElement:
			depth++
			if depth == 2 && x.Name.Local == "rPr" {
				inProps = true
			}
			if depth == 3 && inProps && (x.Name.Local == "vanish" || x.Name.Local == "specVanish") {
				return truthy(attrAnyNS(x, "val"))
			}
		case xml.EndElement:
			if depth == 2 {
				inProps = false
			}
			depth--
		}
	}
	return false
}

// hiddenShape reports whether a buffered shape or drawing carries a hidden
// flag in its properties (cNvPr or docPr hidden). A group with any hidden
// shape inside is dropped whole: which of its texts is hidden cannot be
// told from the outside.
func hiddenShape(toks []xml.Token) bool {
	for _, t := range toks {
		if x, ok := t.(xml.StartElement); ok && (x.Name.Local == "cNvPr" || x.Name.Local == "docPr") {
			if v := attr(x, "", "hidden"); v != "" && truthy(v) {
				return true
			}
		}
	}
	return false
}

func attr(e xml.StartElement, space, local string) string {
	for _, a := range e.Attr {
		if a.Name.Space == space && a.Name.Local == local {
			return a.Value
		}
	}
	return ""
}

func attrOr(e xml.StartElement, space, local, def string) string {
	for _, a := range e.Attr {
		if a.Name.Space == space && a.Name.Local == local {
			return a.Value
		}
	}
	return def
}

// attrAnyNS is the value of an attribute named local in any prefix.
func attrAnyNS(e xml.StartElement, local string) string {
	for _, a := range e.Attr {
		if a.Name.Local == local {
			return a.Value
		}
	}
	return ""
}

// nsStack resolves prefixes while the raw tokens of a part are read.
type nsStack struct{ frames []map[string]string }

func (s *nsStack) push(e xml.StartElement) {
	var m map[string]string
	for _, a := range e.Attr {
		switch {
		case a.Name.Space == "xmlns":
			if m == nil {
				m = map[string]string{}
			}
			m[a.Name.Local] = a.Value
		case a.Name.Space == "" && a.Name.Local == "xmlns":
			if m == nil {
				m = map[string]string{}
			}
			m[""] = a.Value
		}
	}
	s.frames = append(s.frames, m)
}

func (s *nsStack) pop() { s.frames = s.frames[:len(s.frames)-1] }

func (s *nsStack) uri(prefix string) string {
	for i := len(s.frames) - 1; i >= 0; i-- {
		if u, ok := s.frames[i][prefix]; ok {
			return u
		}
	}
	return ""
}

// in reports whether prefix names a namespace whose URI holds kind
// (transitional and strict Office namespaces both do).
func (s *nsStack) in(prefix, kind string) bool { return strings.Contains(s.uri(prefix), kind) }

// xmlFilter copies the raw tokens of one XML part, dropping subtrees.
type xmlFilter struct {
	// drop drops an element and everything in it.
	drop func(e xml.StartElement, ns *nsStack) bool
	// replace, when set, writes these tokens in place of a dropped element.
	replace func(e xml.StartElement) []xml.Token
	// buffer holds an element whole, then hidden decides on it.
	buffer func(e xml.StartElement, ns *nsStack) bool
	hidden func(toks []xml.Token, ns *nsStack) bool

	ns    nsStack
	names []xml.Name
	w     *bufio.Writer
}

// tokenSource yields raw tokens: a decoder, or a buffered element.
type tokenSource interface {
	RawToken() (xml.Token, error)
}

type sliceSource struct{ toks []xml.Token }

func (s *sliceSource) RawToken() (xml.Token, error) {
	if len(s.toks) == 0 {
		return nil, io.EOF
	}
	t := s.toks[0]
	s.toks = s.toks[1:]
	return t, nil
}

func (f *xmlFilter) run(dec *xml.Decoder, w *bufio.Writer) error {
	f.w = w
	if err := f.process(dec); err != nil {
		return err
	}
	if len(f.names) != 0 {
		return errOfficeUnreadable
	}
	return nil
}

func (f *xmlFilter) process(src tokenSource) error {
	for {
		tok, err := src.RawToken()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return errOfficeUnreadable
		}
		if err := f.handle(src, xml.CopyToken(tok)); err != nil {
			return err
		}
	}
}

func (f *xmlFilter) handle(src tokenSource, tok xml.Token) error {
	switch t := tok.(type) {
	case xml.Directive:
		return errOfficeUnreadable
	case xml.Comment:
		return nil
	case xml.ProcInst:
		if len(f.names) == 0 {
			writeProcInst(f.w, t)
		}
		return nil
	case xml.CharData:
		// Outside the root only white space can stand (the line break after
		// the declaration); written as a character reference there, it would
		// make the part unreadable for the parser, so it is left out.
		if len(f.names) == 0 {
			return nil
		}
		writeEscaped(f.w, t)
		return nil
	case xml.EndElement:
		if len(f.names) == 0 || f.names[len(f.names)-1] != t.Name {
			return errOfficeUnreadable
		}
		f.names = f.names[:len(f.names)-1]
		f.ns.pop()
		writeEnd(f.w, t.Name)
		return nil
	case xml.StartElement:
		if len(f.names) >= maxXMLDepth {
			return errOfficeUnreadable
		}
		f.ns.push(t)
		defer func() {
			if len(f.ns.frames) > len(f.names) {
				f.ns.pop()
			}
		}()
		if f.drop != nil && f.drop(t, &f.ns) {
			if _, err := subtree(src, t); err != nil {
				return err
			}
			if f.replace != nil {
				for _, r := range f.replace(t) {
					switch x := r.(type) {
					case xml.StartElement:
						writeStart(f.w, x)
					case xml.EndElement:
						writeEnd(f.w, x.Name)
					}
				}
			}
			return nil
		}
		if f.buffer != nil && f.buffer(t, &f.ns) {
			toks, err := subtree(src, t)
			if err != nil {
				return err
			}
			if f.hidden(toks, &f.ns) {
				return nil
			}
			writeStart(f.w, t)
			f.names = append(f.names, t.Name)
			depth := len(f.names)
			inner := &sliceSource{toks: toks[1 : len(toks)-1]}
			// The children are filtered as any other content; the
			// element's own end closes it.
			buffer := f.buffer
			f.buffer = nil
			err = f.process(inner)
			f.buffer = buffer
			if err != nil {
				return err
			}
			if len(f.names) != depth {
				return errOfficeUnreadable
			}
			f.names = f.names[:depth-1]
			writeEnd(f.w, t.Name)
			return nil
		}
		f.names = append(f.names, t.Name)
		writeStart(f.w, t)
		return nil
	}
	return nil
}

// subtree reads the rest of element start from src and returns it whole,
// start and end included.
func subtree(src tokenSource, start xml.StartElement) ([]xml.Token, error) {
	toks := []xml.Token{start}
	depth := 1
	for depth > 0 {
		tok, err := src.RawToken()
		if err != nil {
			return nil, errOfficeUnreadable
		}
		tok = xml.CopyToken(tok)
		switch tok.(type) {
		case xml.Directive:
			return nil, errOfficeUnreadable
		case xml.StartElement:
			depth++
			if depth > maxXMLDepth {
				return nil, errOfficeUnreadable
			}
		case xml.EndElement:
			depth--
		}
		toks = append(toks, tok)
		if len(toks) > maxBufferedTokens {
			return nil, fmt.Errorf("%w: an element is too large", ErrUnsafeArchive)
		}
	}
	return toks, nil
}

func qname(n xml.Name) string {
	if n.Space == "" {
		return n.Local
	}
	return n.Space + ":" + n.Local
}

func writeStart(w *bufio.Writer, e xml.StartElement) {
	_ = w.WriteByte('<')
	_, _ = w.WriteString(qname(e.Name))
	for _, a := range e.Attr {
		_ = w.WriteByte(' ')
		_, _ = w.WriteString(qname(a.Name))
		_, _ = w.WriteString(`="`)
		_ = xml.EscapeText(w, []byte(a.Value))
		_ = w.WriteByte('"')
	}
	_ = w.WriteByte('>')
}

func writeEnd(w *bufio.Writer, n xml.Name) {
	_, _ = w.WriteString("</")
	_, _ = w.WriteString(qname(n))
	_ = w.WriteByte('>')
}

func writeEscaped(w *bufio.Writer, b []byte) { _ = xml.EscapeText(w, b) }

func writeProcInst(w *bufio.Writer, p xml.ProcInst) {
	_, _ = w.WriteString("<?")
	_, _ = w.WriteString(p.Target)
	if len(p.Inst) > 0 {
		_ = w.WriteByte(' ')
		_, _ = w.Write(p.Inst)
	}
	_, _ = w.WriteString("?>")
}
