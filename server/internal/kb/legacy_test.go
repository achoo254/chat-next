package kb

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"testing"
	"time"
)

// A small previous knowledge base: the owner (acc_owner) with a personal
// Space (a draft, a private note with a file, a trashed note, the memory
// collection), a public Space with a collection, the system account's
// published texts, a hidden public Space, links, share links, reading and
// article images.
const (
	lgOwner, lgOther, lgSystem          = "10000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000002", "10000000-0000-4000-8000-000000000003"
	lgPersonal, lgPublic, lgHiddenSp    = "20000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000002", "20000000-0000-4000-8000-000000000003"
	lgCollPublic, lgCollMemory          = "30000000-0000-4000-8000-000000000001", "30000000-0000-4000-8000-000000000002"
	lgDraft, lgPrivate, lgTrash         = "40000000-0000-4000-8000-000000000001", "40000000-0000-4000-8000-000000000002", "40000000-0000-4000-8000-000000000003"
	lgPub, lgHidden, lgInHiddenSp       = "40000000-0000-4000-8000-000000000004", "40000000-0000-4000-8000-000000000005", "40000000-0000-4000-8000-000000000006"
	lgJourney, lgOtherPub, lgFile       = "40000000-0000-4000-8000-000000000007", "40000000-0000-4000-8000-000000000008", "50000000-0000-4000-8000-000000000001"
	lgLinkOpen, lgLinkHidden, lgLinkOld = "60000000-0000-4000-8000-000000000001", "60000000-0000-4000-8000-000000000002", "60000000-0000-4000-8000-000000000003"
)

var lgT0 = time.Date(2026, 11, 1, 8, 30, 15, 123456000, time.UTC)

func ptr[T any](v T) *T { return &v }

func lgSystemDoc(i int) string { return fmt.Sprintf("70000000-0000-4000-8000-%012d", i) }

func legacySnapshot(systemDocs int) *LegacySnapshot {
	at := func(m int) time.Time { return lgT0.Add(time.Duration(m) * time.Minute) }
	s := &LegacySnapshot{
		Users: []LegacyUser{{ID: lgOwner, Sub: "acc_owner", MemoryPaused: true}, {ID: lgOther, Sub: "acc_other"}, {ID: lgSystem, Sub: LegacySystemSub}},
		Spaces: []LegacySpace{
			{ID: lgPersonal, Name: "Của tôi", Personal: true, OwnerID: lgOwner, CreatedAt: at(0)},
			{ID: lgPublic, Name: "Mạng", SortOrder: 2, CreatedAt: at(1)},
			{ID: lgHiddenSp, Name: "Ẩn", Hidden: true, SortOrder: 3, CreatedAt: at(2)},
		},
		Collections: []LegacyCollection{
			{ID: lgCollPublic, SpaceID: lgPublic, Name: "DNS", SortOrder: 1, CreatedAt: at(3)},
			{ID: lgCollMemory, SpaceID: lgPersonal, Name: "Trí nhớ", Purpose: "memory", CreatedAt: at(4)},
		},
		NotMoved: map[string]int{"copilot_questions": 4},
	}
	doc := func(id, space, coll, title, typ, status string, hidden bool, author string, m int) LegacyDocument {
		return LegacyDocument{ID: id, SpaceID: space, CollectionID: coll, Title: title, Type: typ, Lang: "vi", Status: status, Hidden: hidden,
			AuthorID: author, Tags: []string{"mạng"}, CreatedAt: at(m), UpdatedAt: at(m + 1)}
	}
	trash := doc(lgTrash, lgPersonal, "", "Đã xoá", "note", "private", false, lgOwner, 12)
	trash.DeletedAt = ptr(at(50))
	s.Documents = []LegacyDocument{
		doc(lgDraft, lgPersonal, "", "Nháp", "note", "draft", false, lgOwner, 10),
		doc(lgPrivate, lgPersonal, lgCollMemory, "Tệp riêng", "office", "private", false, lgOwner, 11),
		trash,
		doc(lgPub, lgPublic, lgCollPublic, "DNS là gì", "lab", "approved", false, lgOwner, 13),
		doc(lgHidden, lgPublic, "", "Bài ẩn", "note", "approved", true, lgOwner, 14),
		doc(lgInHiddenSp, lgHiddenSp, "", "Trong Space ẩn", "process", "approved", false, lgOwner, 15),
		doc(lgJourney, lgPersonal, "", "Lối đi", "journey", "draft", false, lgOwner, 16),
		doc(lgOtherPub, lgPublic, "", "Của người khác", "note", "approved", false, lgOther, 17),
	}
	md := func(s string) *string { return &s }
	s.Versions = []LegacyVersion{
		{ID: "80000000-0000-4000-8000-000000000001", DocumentID: lgDraft, Version: 1, Markdown: md("Xem [[dns là gì]] và [[Khác|nhãn]]"), EditorID: lgOwner, Via: "editor", CreatedAt: at(10), UpdatedAt: at(10)},
		{ID: "80000000-0000-4000-8000-000000000002", DocumentID: lgPrivate, Version: 1, FileID: lgFile, EditorID: lgOwner, Via: "editor", CreatedAt: at(11), UpdatedAt: at(11)},
		{ID: "80000000-0000-4000-8000-000000000003", DocumentID: lgTrash, Version: 1, Markdown: md("rác"), EditorID: lgOwner, Via: "editor", CreatedAt: at(12), UpdatedAt: at(30)},
		{ID: "80000000-0000-4000-8000-000000000004", DocumentID: lgPub, Version: 1, Markdown: md("Cũ ![](https://old.example/a.png) ![](/content-img/cu.png)"), EditorID: lgOwner, Via: "api", CreatedAt: at(13), UpdatedAt: at(13)},
		{ID: "80000000-0000-4000-8000-000000000005", DocumentID: lgPub, Version: 2, Markdown: md("# DNS\n\n![sơ đồ](/content-img/dns/so-do.png)"), EditorID: lgOwner, Via: "editor", AIMade: true, Summary: md("sửa"), CreatedAt: at(20), UpdatedAt: at(20)},
		{ID: "80000000-0000-4000-8000-000000000006", DocumentID: lgHidden, Version: 1, Markdown: md("ẩn"), EditorID: lgOwner, Via: "api", CreatedAt: at(14), UpdatedAt: at(14)},
		{ID: "80000000-0000-4000-8000-000000000007", DocumentID: lgInHiddenSp, Version: 1, Markdown: md("trong"), EditorID: lgOwner, Via: "api", CreatedAt: at(15), UpdatedAt: at(15)},
		{ID: "80000000-0000-4000-8000-000000000008", DocumentID: lgJourney, Version: 1, Markdown: md("lối đi"), EditorID: lgOwner, Via: "editor", CreatedAt: at(16), UpdatedAt: at(16)},
		{ID: "80000000-0000-4000-8000-000000000009", DocumentID: lgOtherPub, Version: 1, Markdown: md("khác"), EditorID: lgOther, Via: "editor", RestoredFrom: ptr(1), CreatedAt: at(17), UpdatedAt: at(17)},
	}
	s.Files = []LegacyFile{{ID: lgFile, StorageKey: "key1", Name: "bao-cao.pdf", MIME: "application/pdf", Size: int64(len(testPDF)),
		SHA256: hexSHA(testPDF), OwnerID: lgOwner, DocumentID: lgPrivate, CreatedAt: at(11)}}
	s.Links = []LegacyLink{
		{ID: "90000000-0000-4000-8000-000000000001", SourceID: lgDraft, TargetID: lgPub, Kind: "wikilink", CreatedAt: at(21)},
		{ID: "90000000-0000-4000-8000-000000000002", SourceID: lgDraft, TargetID: lgOtherPub, Kind: "relation", Label: ptr("liên quan"), CreatedAt: at(22)},
	}
	s.ShareLinks = []LegacyShareLink{
		{ID: lgLinkOpen, DocumentID: lgPub, TokenHash: strings.Repeat("a", 64), Last4: "AAAA", CreatedBy: lgOwner, CreatedAt: at(23)},
		{ID: lgLinkHidden, DocumentID: lgHidden, TokenHash: strings.Repeat("b", 64), Last4: "BBBB", CreatedBy: lgOwner, CreatedAt: at(24)},
		{ID: lgLinkOld, DocumentID: lgOtherPub, TokenHash: strings.Repeat("c", 64), Last4: "CCCC", CreatedBy: lgOther, ExpiresAt: ptr(at(25)), CreatedAt: at(5)},
	}
	s.Reading = []LegacyReading{{UserID: lgOwner, DocumentID: lgPub, Progress: 40, Anchor: ptr("dns"), UpdatedAt: at(26)}}
	s.Favorites = []LegacyFavorite{{UserID: lgOther, DocumentID: lgPub, CreatedAt: at(27)}}
	s.Images = []LegacyImage{
		{Path: "/content-img/dns/so-do.png", SHA256: hexSHA(pngBytes), Size: int64(len(pngBytes))},
		{Path: "/content-img/cu.png", SHA256: hexSHA(pngBytes), Size: int64(len(pngBytes))},
	}
	for i := range systemDocs {
		id := lgSystemDoc(i)
		s.Documents = append(s.Documents, doc(id, lgPublic, lgCollPublic, fmt.Sprintf("Học Cloud %d", i), "note", "approved", false, lgSystem, 30+i))
		s.Versions = append(s.Versions, LegacyVersion{ID: fmt.Sprintf("81000000-0000-4000-8000-%012d", i), DocumentID: id, Version: 1,
			Markdown: md(fmt.Sprintf("bài %d", i)), EditorID: lgSystem, Via: "import", CreatedAt: at(30 + i), UpdatedAt: at(30 + i)})
	}
	for i := range s.Documents {
		d := &s.Documents[i]
		for _, v := range s.Versions {
			if v.DocumentID == d.ID && v.Markdown != nil {
				d.ContentHash = contentHash(*v.Markdown)
			}
		}
	}
	return s
}

var testPDF = []byte("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n")

var lgAccounts = map[string]int64{"acc_owner": 11, "acc_other": 12}

func lgPolicy() ImportPolicy {
	return ImportPolicy{OwnerSub: "acc_owner", At: lgT0.Add(48 * time.Hour)}
}

func TestPlanImport(t *testing.T) {
	p, err := planImport(legacySnapshot(LegacySystemDocuments), lgAccounts, lgPolicy())
	if err != nil {
		t.Fatal(err)
	}
	docs := map[string]importDocument{}
	for _, d := range p.documents {
		docs[d.ID] = d
	}
	// Scope from the Space; public only when published and shown.
	for id, want := range map[string]struct {
		scope         string
		public, index bool
		kind          string
	}{
		lgDraft: {"personal", false, false, "note"}, lgPrivate: {"personal", false, false, "office"}, lgPub: {"library", true, true, "lab"},
		lgHidden: {"library", false, false, "note"}, lgInHiddenSp: {"library", false, false, "process"}, lgJourney: {"personal", false, false, "note"},
	} {
		d := docs[id]
		if d.Scope != want.scope || d.Public != want.public || d.Indexable != want.index || d.Kind != want.kind {
			t.Errorf("%s: %+v, want %+v", id, d, want)
		}
	}
	if d := docs[lgSystemDoc(0)]; d.Owner != 11 || !d.Public {
		t.Errorf("a system document goes to the owner, public: %+v", d)
	}
	if d := docs[lgOtherPub]; d.Owner != 12 {
		t.Errorf("another account keeps its document: %+v", d)
	}
	if docs[lgTrash].DeletedAt == nil {
		t.Error("the trash is kept")
	}
	// Collections: only the memory comes over, at the top level; the name of
	// any other collection and of a public Space becomes a tag (ADR 0044).
	if len(p.collections) != 1 {
		t.Fatalf("collections: %+v", p.collections)
	}
	if c := p.collections[0]; c.ID != lgCollMemory || c.Owner != 11 || c.Purpose != "memory" || c.Parent != "" {
		t.Errorf("memory: %+v", c)
	}
	if docs[lgPrivate].Collection != lgCollMemory {
		t.Errorf("a memory document stays in the memory: %+v", docs[lgPrivate])
	}
	tags := map[string][]string{}
	for _, tg := range p.tags {
		tags[tg.Document] = append(tags[tg.Document], tg.Tag)
	}
	for id, want := range map[string][]string{
		lgPub:      {"mạng", "DNS"}, // the Space «Mạng» is there already, case aside
		lgHidden:   {"mạng"},
		lgOtherPub: {"mạng"},
		lgDraft:    {"mạng"},
		lgPrivate:  {"mạng"},
	} {
		got := slices.Clone(tags[id])
		slices.Sort(got)
		slices.Sort(want)
		if !slices.Equal(got, want) {
			t.Errorf("tags of %s: %q, want %q", id, got, want)
		}
	}
	for _, id := range []string{lgPub, lgHidden, lgOtherPub, lgDraft, lgJourney} {
		if docs[id].Collection != "" {
			t.Errorf("%s is in a collection: %+v", id, docs[id])
		}
	}
	// What the owner reviews.
	if p.summary.Demoted != 2 || len(p.review.Demoted) != 2 || p.summary.JourneysAsNotes != 1 {
		t.Errorf("demoted %d, journeys %d", p.summary.Demoted, p.summary.JourneysAsNotes)
	}
	links := map[string]importShareLink{}
	for _, l := range p.shareLinks {
		links[l.ID] = l
	}
	if links[lgLinkOpen].RevokedByImport || !links[lgLinkHidden].RevokedByImport || links[lgLinkOld].RevokedByImport {
		t.Errorf("only the link of the hidden document is revoked: %+v", links)
	}
	if p.summary.ShareLinks.Live != 2 || p.summary.ShareLinks.Revoked != 1 || len(p.review.RevokedLinks) != 1 {
		t.Errorf("share links: %+v", p.summary.ShareLinks)
	}
	// Versions: the system account's edits go to the owner; a file
	// version's hash is the file's; the title is the document's.
	for _, v := range p.versions {
		if v.Document == lgPrivate && v.ContentHash != hexSHA(testPDF) {
			t.Error("a file version keeps the file's hash")
		}
		if v.Document == lgSystemDoc(1) && v.Author != 11 {
			t.Error("system edits go to the owner")
		}
		if v.Document == lgPub && v.Title != "DNS là gì" {
			t.Error("versions take the document's title")
		}
	}
	// [[ ]] keeps what the source wrote; the relation is listed.
	for _, l := range p.links {
		if l.Kind == "wikilink" && l.TargetTitle != "dns là gì" {
			t.Errorf("written title %q", l.TargetTitle)
		}
	}
	if len(p.review.Relations) != 1 || p.summary.NotMoved["version_updated_at"] != 1 {
		t.Errorf("relations %d, updated versions %d", len(p.review.Relations), p.summary.NotMoved["version_updated_at"])
	}
	// One image copy per document and address, old versions included; the
	// external image of an old version is listed, not fetched.
	if len(p.articleImages) != 2 || p.summary.Images.PathsLatest != 1 || p.review.ExternalImagesOlder["old.example"] != 1 {
		t.Errorf("images %d latest %d external %v", len(p.articleImages), p.summary.Images.PathsLatest, p.review.ExternalImagesOlder)
	}
	if len(p.memorySettings) != 1 || !p.memorySettings[0].Paused || len(p.pins) != 1 || p.pins[0].User != 12 {
		t.Error("memory settings and pins follow their accounts")
	}
	// The same input plans the same rows.
	again, err := planImport(legacySnapshot(LegacySystemDocuments), lgAccounts, lgPolicy())
	if err != nil {
		t.Fatal(err)
	}
	for _, tb := range importTables {
		if p.summary.Hashes[tb] != again.summary.Hashes[tb] {
			t.Errorf("%s: hash differs on a second plan", tb)
		}
	}
}

func TestPlanImportApprovals(t *testing.T) {
	pol := lgPolicy()
	pol.KeepPublic = []string{lgHidden}
	pol.KeepLinks = []string{lgLinkHidden}
	p, err := planImport(legacySnapshot(LegacySystemDocuments), lgAccounts, pol)
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range p.documents {
		if d.ID == lgHidden && (!d.Public || d.Indexable) {
			t.Errorf("an approved hidden document is public, never indexed: %+v", d)
		}
	}
	if p.summary.KeptPublic != 1 || p.summary.ShareLinks.Kept != 1 || p.summary.ShareLinks.Revoked != 0 {
		t.Errorf("approvals: %+v %+v", p.summary.KeptPublic, p.summary.ShareLinks)
	}
	for name, pol := range map[string]ImportPolicy{
		"keep a document that is not hidden": {OwnerSub: "acc_owner", At: pol.At, KeepPublic: []string{lgPub}},
		"keep a link that opens no more":     {OwnerSub: "acc_owner", At: pol.At, KeepLinks: []string{lgLinkOpen}},
	} {
		if _, err := planImport(legacySnapshot(LegacySystemDocuments), lgAccounts, pol); !errors.Is(err, ErrImportStop) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestPlanImportStops(t *testing.T) {
	for name, tc := range map[string]struct {
		edit     func(*LegacySnapshot)
		accounts map[string]int64
		owner    string
	}{
		"system account with fewer texts": {edit: func(s *LegacySnapshot) { *s = *legacySnapshot(LegacySystemDocuments - 1) }},
		"system account with a hidden text": {edit: func(s *LegacySnapshot) {
			for i := range s.Documents {
				if s.Documents[i].AuthorID == lgSystem {
					s.Documents[i].Hidden = true
					return
				}
			}
		}},
		"system account with a draft": {edit: func(s *LegacySnapshot) {
			for i := range s.Documents {
				if s.Documents[i].AuthorID == lgSystem {
					s.Documents[i].Status = "draft"
					return
				}
			}
		}},
		"system account under another sub":  {edit: func(s *LegacySnapshot) { s.Users[2].Sub = "system:other" }},
		"account without a chat account":    {accounts: map[string]int64{"acc_owner": 11}},
		"no owner":                          {owner: "-"},
		"owner unknown to the chat":         {owner: "acc_nobody"},
		"image missing in a latest version": {edit: func(s *LegacySnapshot) { s.Images = s.Images[1:] }},
		"external image in a latest version": {edit: func(s *LegacySnapshot) {
			s.Versions[0].Markdown = ptr("![x](https://elsewhere.example/x.png)")
		}},
		"unknown document type": {edit: func(s *LegacySnapshot) { s.Documents[0].Type = "canvas" }},
		"document in another account's personal Space": {edit: func(s *LegacySnapshot) {
			for i := range s.Documents {
				if s.Documents[i].ID == lgOtherPub {
					s.Documents[i].SpaceID = lgPersonal
				}
			}
		}},
		"reference to an account the snapshot lacks": {edit: func(s *LegacySnapshot) { s.Reading[0].UserID = "10000000-0000-4000-8000-000000000099" }},
		"title over the bound":                       {edit: func(s *LegacySnapshot) { s.Documents[0].Title = strings.Repeat("x", 201) }},
	} {
		t.Run(name, func(t *testing.T) {
			s := legacySnapshot(LegacySystemDocuments)
			if tc.edit != nil {
				tc.edit(s)
			}
			accounts := lgAccounts
			if tc.accounts != nil {
				accounts = tc.accounts
			}
			pol := lgPolicy()
			switch tc.owner {
			case "-":
				pol.OwnerSub = ""
			case "":
			default:
				pol.OwnerSub = tc.owner
			}
			if _, err := planImport(s, accounts, pol); !errors.Is(err, ErrImportStop) {
				t.Fatalf("got %v, want a stop", err)
			}
		})
	}
}

func TestSnapshotID(t *testing.T) {
	a, err := legacySnapshot(3).ID()
	if err != nil {
		t.Fatal(err)
	}
	s := legacySnapshot(3)
	slices.Reverse(s.Documents)
	for i := range s.Versions {
		s.Versions[i].CreatedAt = s.Versions[i].CreatedAt.In(time.FixedZone("ICT", 7*3600))
	}
	if b, _ := s.ID(); b != a {
		t.Error("order and time zone change the snapshot id")
	}
	s = legacySnapshot(3)
	*s.Versions[0].Markdown += " "
	if b, _ := s.ID(); b == a {
		t.Error("a changed text keeps the snapshot id")
	}
	s = legacySnapshot(3)
	s.Images[0].SHA256 = strings.Repeat("0", 64)
	if b, _ := s.ID(); b == a {
		t.Error("a changed image keeps the snapshot id")
	}
}

// importEnv is a fixture with files, frozen, and the bytes of the snapshot.
type importEnv struct {
	*fileEnv
	snap *LegacySnapshot
	id   string
}

func newImportEnv(t *testing.T) *importEnv {
	f := newFixture(t)
	e := withFiles(t, f)
	f.to(StateLegacy, StateFrozen)
	snap := legacySnapshot(LegacySystemDocuments)
	id, err := snap.ID()
	if err != nil {
		t.Fatal(err)
	}
	return &importEnv{fileEnv: e, snap: snap, id: id}
}

func (e *importEnv) source() ImportSource {
	return ImportSource{
		Snapshot: e.snap,
		OpenFile: func(key string) (io.ReadCloser, error) {
			if key != "key1" {
				return nil, errors.New("no such file")
			}
			return io.NopCloser(bytes.NewReader(testPDF)), nil
		},
		OpenImage: func(string) (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(pngBytes)), nil },
	}
}

func (e *importEnv) policy() ImportPolicy {
	return ImportPolicy{OwnerSub: "acc_owner", At: time.Now().UTC().Truncate(time.Microsecond)}
}

func (e *importEnv) mustImport() ImportResult {
	e.t.Helper()
	res, err := e.svc.Import(context.Background(), e.source(), e.policy(), e.id)
	if err != nil {
		e.t.Fatal(err)
	}
	return res
}

func (e *importEnv) verify() VerifyResult {
	e.t.Helper()
	res, err := e.svc.VerifyImport(context.Background(), legacySnapshot(LegacySystemDocuments))
	if err != nil {
		e.t.Fatal(err)
	}
	return res
}

func TestImportAndVerify(t *testing.T) {
	ctx := context.Background()
	e := newImportEnv(t)

	// Only the approved snapshot, only in frozen.
	_, err := e.svc.Import(ctx, e.source(), e.policy(), strings.Repeat("0", 64))
	isErr(t, err, ErrImportStop, "another snapshot")

	res := e.mustImport()
	if res.Summary.Rows["documents"] != 8+LegacySystemDocuments || res.Summary.Rows["files"] != 3 {
		t.Fatalf("rows: %v", res.Summary.Rows)
	}
	if n := e.count(`SELECT count(*) FROM kb.extractions`); n != 1 {
		t.Errorf("queued texts: %d", n)
	}
	if n := e.count(`SELECT count(*) FROM kb.search_state`); n != 8+LegacySystemDocuments {
		t.Errorf("indexed: %d", n)
	}
	if n := e.count(`SELECT count(*) FROM kb.share_links WHERE revoked_at IS NOT NULL`); n != 1 {
		t.Errorf("revoked links: %d", n)
	}
	if e.kbObjects() != 3 || e.tempLeft() != 0 {
		t.Errorf("objects %d, temp %d", e.kbObjects(), e.tempLeft())
	}
	// A second import into the same schema is refused.
	_, err = e.svc.Import(ctx, e.source(), e.policy(), e.id)
	isErr(t, err, ErrImportStop, "import twice")

	// chat-read waits for the verification.
	if err := Change(ctx, e.connect, e.path, func(sw Switch) (Switch, error) { sw.State = StateChatRead; return sw, nil }); err == nil {
		t.Fatal("chat-read before the verification")
	}
	v := e.verify()
	if !v.OK || !v.Marked || v.Objects.Checked != 3 {
		t.Fatalf("verify: %+v", v)
	}
	e.to(StateChatRead)

	// The documents read as imported: the owner sees the system texts,
	// a guest sees only what was public, an image opens by its old address.
	d, err := e.svc.GetDocument(ctx, Viewer{e.owner}, lgPub)
	if err != nil || d.Markdown != "# DNS\n\n![sơ đồ](/content-img/dns/so-do.png)" || !d.IsPublic {
		t.Fatalf("read: %+v %v", d, err)
	}
	_, err = e.svc.GetDocument(ctx, Guest, lgHidden)
	isErr(t, err, ErrNotFound, "a hidden document is no longer public")
	if _, err := e.svc.GetDocument(ctx, Guest, lgSystemDoc(5)); err != nil {
		t.Fatalf("system text: %v", err)
	}
	img, err := e.svc.OpenLegacyImage(ctx, Guest, "/content-img/dns/so-do.png")
	if err != nil {
		t.Fatal(err)
	}
	_ = img.Body.Close()
	if res, err := e.svc.Search(ctx, Viewer{e.owner}, SearchRequest{Query: "dns"}); err != nil || len(res.Hits) == 0 {
		t.Fatalf("search: %+v %v", res, err)
	}
}

func TestVerifyCatchesDifferences(t *testing.T) {
	for name, tc := range map[string]struct {
		change func(e *importEnv)
		table  string
	}{
		"a title":                 {func(e *importEnv) { e.exec(`UPDATE kb.documents SET title = title || '!' WHERE id = $1`, lgPub) }, "documents"},
		"made public":             {func(e *importEnv) { e.exec(`UPDATE kb.documents SET is_public = true WHERE id = $1`, lgHidden) }, "documents"},
		"another owner":           {func(e *importEnv) { e.exec(`UPDATE kb.documents SET owner_id = $2 WHERE id = $1`, lgPub, e.other) }, "documents"},
		"a lost tag":              {func(e *importEnv) { e.exec(`DELETE FROM kb.tags WHERE document_id = $1`, lgPub) }, "tags"},
		"a reopened link":         {func(e *importEnv) { e.exec(`UPDATE kb.share_links SET revoked_at = NULL WHERE id = $1`, lgLinkHidden) }, "share_links"},
		"a lost reading position": {func(e *importEnv) { e.exec(`DELETE FROM kb.reading_progress`) }, "reading_progress"},
		"a link target": {func(e *importEnv) {
			e.exec(`UPDATE kb.links SET target_title = 'khác' WHERE kind = 'wikilink'`)
		}, "links"},
		"a changed text": {func(e *importEnv) {
			e.exec(`ALTER TABLE kb.versions DISABLE TRIGGER versions_immutable`)
			e.exec(`UPDATE kb.versions SET markdown = markdown || ' ' WHERE document_id = $1 AND version = 2`, lgPub)
			e.exec(`ALTER TABLE kb.versions ENABLE TRIGGER versions_immutable`)
		}, "versions"},
	} {
		t.Run(name, func(t *testing.T) {
			e := newImportEnv(t)
			e.mustImport()
			tc.change(e)
			v := e.verify()
			if v.OK || v.Marked {
				t.Fatalf("passed after %s", name)
			}
			c := v.Tables[tc.table]
			if c.ExpectedHash == c.ActualHash {
				t.Fatalf("%s: the hash did not change: %+v", tc.table, v.Problems)
			}
		})
	}
	t.Run("a damaged object", func(t *testing.T) {
		e := newImportEnv(t)
		e.mustImport()
		key := e.keyOf(lgFile)
		if err := e.fs.Delete(context.Background(), key); err != nil {
			t.Fatal(err)
		}
		if v := e.verify(); v.OK || v.Objects.Bad != 1 {
			t.Fatalf("verify: %+v", v)
		}
	})
	t.Run("a changed source", func(t *testing.T) {
		e := newImportEnv(t)
		e.mustImport()
		s := legacySnapshot(LegacySystemDocuments)
		s.Documents[0].Title += "?"
		v, err := e.svc.VerifyImport(context.Background(), s)
		if err != nil {
			t.Fatal(err)
		}
		if v.OK || !strings.Contains(strings.Join(v.Problems, "\n"), "source changed") {
			t.Fatalf("verify: %+v", v.Problems)
		}
	})
}

func TestImportRefused(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	e := &importEnv{fileEnv: withFiles(t, f), snap: legacySnapshot(LegacySystemDocuments)}
	e.id, _ = e.snap.ID()
	f.to(StateLegacy)
	_, err := e.svc.Import(ctx, e.source(), e.policy(), e.id)
	isErr(t, err, ErrClosed, "legacy")
	f.to(StateFrozen)
	f.hold(true)
	_, err = e.svc.Import(ctx, e.source(), e.policy(), e.id)
	isErr(t, err, ErrClosed, "hold")
	f.hold(false)
	// A schema that holds anything is no target.
	f.exec(`INSERT INTO kb.collections (id, tenant_id, owner_id, name, purpose) VALUES ($1, $2, $3, 'x', 'memory')`, newUUID(), tenant, f.owner)
	_, err = e.svc.Import(ctx, e.source(), e.policy(), e.id)
	isErr(t, err, ErrImportStop, "not empty")
	f.exec(`DELETE FROM kb.collections`)
	// A file that differs from the snapshot stops it before any row.
	src := e.source()
	src.OpenFile = func(string) (io.ReadCloser, error) { return io.NopCloser(strings.NewReader("other")), nil }
	_, err = e.svc.Import(ctx, src, e.policy(), e.id)
	isErr(t, err, ErrImportStop, "file differs")
	if n := f.count(`SELECT count(*) FROM kb.files`) + f.count(`SELECT count(*) FROM kb.import_runs`); n != 0 {
		t.Fatalf("%d rows left", n)
	}
}

func TestImportCutShortIsDiscarded(t *testing.T) {
	ctx := context.Background()
	e := newImportEnv(t)
	e.objects.failParts.Store(true)
	_, err := e.svc.Import(ctx, e.source(), e.policy(), e.id)
	if !errors.Is(err, errStorage) {
		t.Fatalf("got %v", err)
	}
	if n := e.count(`SELECT count(*) FROM kb.files`) + e.count(`SELECT count(*) FROM kb.import_runs`); n != 0 {
		t.Fatalf("%d rows left after a failed import", n)
	}
	if n := e.count(`SELECT count(*) FROM public.kb_object_trash`); n != 3 {
		t.Fatalf("queued objects: %d", n)
	}
	e.objects.failParts.Store(false)
	e.mustImport()
	if v := e.verify(); !v.OK {
		t.Fatalf("verify after a retry: %v", v.Problems)
	}
}

// Back to legacy, the import is void: it is never served, a new import
// goes into a clean schema, and the void one is kept aside.
func TestImportVoidAndAgain(t *testing.T) {
	ctx := context.Background()
	e := newImportEnv(t)
	e.mustImport()
	if v := e.verify(); !v.OK {
		t.Fatal(v.Problems)
	}
	e.to(StateChatRead, StateLegacy)
	if st, _ := e.svc.ImportState(ctx); st != "void+verified" {
		t.Fatalf("state %q", st)
	}
	_, err := e.svc.GetDocument(ctx, Viewer{e.owner}, lgPub)
	isErr(t, err, ErrClosed, "legacy serves nothing")
	e.to(StateFrozen)
	if err := Change(ctx, e.connect, e.path, func(sw Switch) (Switch, error) { sw.State = StateChatRead; return sw, nil }); err == nil {
		t.Fatal("a void import was served again")
	}
	_, err = e.svc.Import(ctx, e.source(), e.policy(), e.id)
	isErr(t, err, ErrImportStop, "import next to a void one")
	_, err = e.svc.VerifyImport(ctx, legacySnapshot(LegacySystemDocuments))
	if err != nil {
		t.Fatal(err)
	}
	if st, _ := e.svc.ImportState(ctx); st != "void+verified" {
		t.Fatalf("verify revived the import: %q", st)
	}

	// The source changed in legacy: a new snapshot.
	e.snap.Documents[0].Title = "Nháp sửa"
	e.id, _ = e.snap.ID()
	aside, err := SetAsideImport(ctx, e.connect, e.path, e.url, quiet(), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if n := e.count(`SELECT count(*) FROM ` + aside + `.documents`); n != 8+LegacySystemDocuments {
		t.Fatalf("set aside %d documents", n)
	}
	e.mustImport()
	v, err := e.svc.VerifyImport(ctx, e.snap)
	if err != nil || !v.OK {
		t.Fatalf("verify the new import: %v %v", err, v.Problems)
	}
	var title string
	if err := e.st.Pool().QueryRow(ctx, `SELECT title FROM kb.documents WHERE id = $1`, lgDraft).Scan(&title); err != nil || title != "Nháp sửa" {
		t.Fatalf("the new import holds %q", title)
	}
	e.to(StateChatRead)
	// Set aside refuses once the chat serves.
	if _, err := SetAsideImport(ctx, e.connect, e.path, e.url, quiet(), time.Now()); err == nil {
		t.Fatal("set aside in chat-read")
	}
}
