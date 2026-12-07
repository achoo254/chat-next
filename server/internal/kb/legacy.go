package kb

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"app.local/server/internal/vifold"
)

// The previous knowledge base (kb-next) as one snapshot read after its writes
// were frozen, and what importing it into schema kb makes of it. Everything
// here is pure: the same snapshot, accounts and policy always give the same
// plan, so a second run and the verification find the same rows.

// LegacySystemSub is the account the earlier Học Cloud import wrote its texts
// under. It is the one account of the previous knowledge base that has no
// chat account: its texts go to the owner (ImportPolicy.OwnerSub), and only
// while it holds exactly LegacySystemDocuments published texts.
const (
	LegacySystemSub       = "system:hoc-cloud"
	LegacySystemDocuments = 33
)

// LegacyImagePrefix is where the previous web app served the images its
// articles use; they live in the web build, not in its database.
const LegacyImagePrefix = "/content-img/"

// ErrImportStop: the snapshot holds something the import may not decide on
// its own (an unknown account, a count that differs, a missing image). The
// owner decides before anything is written.
var ErrImportStop = errors.New("kb: import stopped; ask the owner")

func stop(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrImportStop, fmt.Sprintf(format, args...))
}

// LegacyUser is an account of the previous knowledge base.
type LegacyUser struct {
	ID              string `json:"id"`
	Sub             string `json:"sub"`
	MemoryPaused    bool   `json:"memory_paused"`
	MemorySensitive bool   `json:"memory_sensitive"`
	// Gone: removed or deleted there.
	Gone bool `json:"gone"`
}

// LegacySpace is a Space: one owner's personal Space, or a public one.
type LegacySpace struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Personal  bool      `json:"personal"`
	OwnerID   string    `json:"owner_id"`
	Hidden    bool      `json:"hidden"`
	SortOrder int       `json:"sort_order"`
	CreatedAt time.Time `json:"created_at"`
}

// LegacyCollection is a Collection of a Space.
type LegacyCollection struct {
	ID        string    `json:"id"`
	SpaceID   string    `json:"space_id"`
	Name      string    `json:"name"`
	SortOrder int       `json:"sort_order"`
	Purpose   string    `json:"purpose"`
	CreatedAt time.Time `json:"created_at"`
}

// LegacyDocument is a document, Status as the previous knowledge base kept it
// (approved is published).
type LegacyDocument struct {
	ID                 string     `json:"id"`
	SpaceID            string     `json:"space_id"`
	CollectionID       string     `json:"collection_id"`
	Title              string     `json:"title"`
	Type               string     `json:"type"`
	Lang               string     `json:"lang"`
	TranslationGroupID string     `json:"translation_group_id"`
	Status             string     `json:"status"`
	Hidden             bool       `json:"hidden"`
	AuthorID           string     `json:"author_id"`
	Tags               []string   `json:"tags"`
	SortOrder          int        `json:"sort_order"`
	ContentHash        string     `json:"content_hash"`
	CreatedAt          time.Time  `json:"created_at"`
	UpdatedAt          time.Time  `json:"updated_at"`
	DeletedAt          *time.Time `json:"deleted_at"`
}

// LegacyVersion is a saved version of a document.
type LegacyVersion struct {
	ID           string    `json:"id"`
	DocumentID   string    `json:"document_id"`
	Version      int       `json:"version"`
	Markdown     *string   `json:"markdown"`
	FileID       string    `json:"file_id"`
	EditorID     string    `json:"editor_id"`
	Via          string    `json:"via"`
	AIMade       bool      `json:"ai_made"`
	Summary      *string   `json:"summary"`
	RestoredFrom *int      `json:"restored_from"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// LegacyFile is a stored file; StorageKey names it in the files directory.
type LegacyFile struct {
	ID         string    `json:"id"`
	StorageKey string    `json:"storage_key"`
	Name       string    `json:"name"`
	MIME       string    `json:"mime"`
	Size       int64     `json:"size"`
	SHA256     string    `json:"sha256"`
	OwnerID    string    `json:"owner_id"`
	DocumentID string    `json:"document_id"`
	CreatedAt  time.Time `json:"created_at"`
}

// LegacyLink is a [[ ]] link (wikilink) or a labelled relation.
type LegacyLink struct {
	ID        string    `json:"id"`
	SourceID  string    `json:"source_id"`
	TargetID  string    `json:"target_id"`
	Kind      string    `json:"kind"`
	Label     *string   `json:"label"`
	CreatedAt time.Time `json:"created_at"`
}

// LegacyShareLink is a share link; only the SHA-256 of its token is kept.
type LegacyShareLink struct {
	ID         string     `json:"id"`
	DocumentID string     `json:"document_id"`
	TokenHash  string     `json:"token_hash"`
	Last4      string     `json:"last4"`
	CreatedBy  string     `json:"created_by"`
	ExpiresAt  *time.Time `json:"expires_at"`
	RevokedAt  *time.Time `json:"revoked_at"`
	CreatedAt  time.Time  `json:"created_at"`
}

// LegacyReading is how far a user read a document.
type LegacyReading struct {
	UserID     string    `json:"user_id"`
	DocumentID string    `json:"document_id"`
	Progress   int       `json:"progress"`
	Anchor     *string   `json:"anchor"`
	UpdatedAt  time.Time `json:"updated_at"`
}

// LegacyFavorite is a document a user marked (a pin in the chat).
type LegacyFavorite struct {
	UserID     string    `json:"user_id"`
	DocumentID string    `json:"document_id"`
	CreatedAt  time.Time `json:"created_at"`
}

// LegacyMemoryUndo is an AI memory write that could be undone.
type LegacyMemoryUndo struct {
	TokenHash       string     `json:"token_hash"`
	UserID          string     `json:"user_id"`
	DocumentID      string     `json:"document_id"`
	Action          string     `json:"action"`
	PreviousVersion *int       `json:"previous_version"`
	WrittenVersion  int        `json:"written_version"`
	Line            string     `json:"line"`
	ExpiresAt       time.Time  `json:"expires_at"`
	UsedAt          *time.Time `json:"used_at"`
	CreatedAt       time.Time  `json:"created_at"`
}

// LegacyImage is an article image of the web build: Path is the address the
// articles use (LegacyImagePrefix and the file's path below it).
type LegacyImage struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// LegacySnapshot is everything the import reads. NotMoved counts the rows of
// the tables nothing is imported from (they stay in the encrypted backup).
type LegacySnapshot struct {
	Users       []LegacyUser       `json:"users"`
	Spaces      []LegacySpace      `json:"spaces"`
	Collections []LegacyCollection `json:"collections"`
	Documents   []LegacyDocument   `json:"documents"`
	Versions    []LegacyVersion    `json:"versions"`
	Files       []LegacyFile       `json:"files"`
	Links       []LegacyLink       `json:"links"`
	ShareLinks  []LegacyShareLink  `json:"share_links"`
	Reading     []LegacyReading    `json:"reading"`
	Favorites   []LegacyFavorite   `json:"favorites"`
	MemoryUndos []LegacyMemoryUndo `json:"memory_undos"`
	Images      []LegacyImage      `json:"images"`
	NotMoved    map[string]int     `json:"not_moved"`
}

// normalize sorts every list and puts every time in UTC, so equal snapshots
// encode equally.
func (s *LegacySnapshot) normalize() {
	utc := func(t *time.Time) {
		if t != nil {
			*t = t.UTC()
		}
	}
	for i := range s.Spaces {
		utc(&s.Spaces[i].CreatedAt)
	}
	for i := range s.Collections {
		utc(&s.Collections[i].CreatedAt)
	}
	for i := range s.Documents {
		d := &s.Documents[i]
		utc(&d.CreatedAt)
		utc(&d.UpdatedAt)
		utc(d.DeletedAt)
	}
	for i := range s.Versions {
		utc(&s.Versions[i].CreatedAt)
		utc(&s.Versions[i].UpdatedAt)
	}
	for i := range s.Files {
		utc(&s.Files[i].CreatedAt)
	}
	for i := range s.Links {
		utc(&s.Links[i].CreatedAt)
	}
	for i := range s.ShareLinks {
		l := &s.ShareLinks[i]
		utc(&l.CreatedAt)
		utc(l.ExpiresAt)
		utc(l.RevokedAt)
	}
	for i := range s.Reading {
		utc(&s.Reading[i].UpdatedAt)
	}
	for i := range s.Favorites {
		utc(&s.Favorites[i].CreatedAt)
	}
	for i := range s.MemoryUndos {
		m := &s.MemoryUndos[i]
		utc(&m.ExpiresAt)
		utc(&m.CreatedAt)
		utc(m.UsedAt)
	}
	slices.SortFunc(s.Users, func(a, b LegacyUser) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(s.Spaces, func(a, b LegacySpace) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(s.Collections, func(a, b LegacyCollection) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(s.Documents, func(a, b LegacyDocument) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(s.Versions, func(a, b LegacyVersion) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(s.Files, func(a, b LegacyFile) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(s.Links, func(a, b LegacyLink) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(s.ShareLinks, func(a, b LegacyShareLink) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(s.Reading, func(a, b LegacyReading) int {
		return cmp.Or(cmp.Compare(a.UserID, b.UserID), cmp.Compare(a.DocumentID, b.DocumentID))
	})
	slices.SortFunc(s.Favorites, func(a, b LegacyFavorite) int {
		return cmp.Or(cmp.Compare(a.UserID, b.UserID), cmp.Compare(a.DocumentID, b.DocumentID))
	})
	slices.SortFunc(s.MemoryUndos, func(a, b LegacyMemoryUndo) int { return cmp.Compare(a.TokenHash, b.TokenHash) })
	slices.SortFunc(s.Images, func(a, b LegacyImage) int { return cmp.Compare(a.Path, b.Path) })
	for i := range s.Documents {
		if s.Documents[i].Tags == nil {
			s.Documents[i].Tags = []string{}
		}
	}
}

// ID is the fingerprint of the snapshot: the SHA-256 of its canonical JSON,
// file and image hashes included. Any change in the source changes it.
func (s *LegacySnapshot) ID() (string, error) {
	s.normalize()
	b, err := json.Marshal(s)
	if err != nil {
		return "", fmt.Errorf("kb: snapshot: %w", err)
	}
	h := sha256.Sum256(append([]byte("kb legacy snapshot 1\n"), b...))
	return hex.EncodeToString(h[:]), nil
}

// ImportPolicy is what the owner decided for an import. At is the time the
// import decides by: which share links are still live, and when the links it
// revokes are revoked.
type ImportPolicy struct {
	// OwnerSub is the IdP account that receives the documents of
	// LegacySystemSub.
	OwnerSub string `json:"owner_sub"`
	// KeepPublic are documents the owner approved, one by one, to stay
	// public although they were hidden.
	KeepPublic []string `json:"keep_public"`
	// KeepLinks are share links the owner approved, one by one, to stay live
	// although they open more after the import than before.
	KeepLinks []string  `json:"keep_links"`
	At        time.Time `json:"at"`
}

// Rows the import writes, as plain values (their canonical line is what the
// hashes and the verification compare).
type (
	importCollection struct {
		ID, Name, Purpose, Parent string
		Owner                     int64
		SortOrder                 int
		CreatedAt                 time.Time
	}
	importDocument struct {
		ID, Scope, Collection, Title, Kind, Lang, TranslationGroup string
		Owner                                                      int64
		Public, Indexable                                          bool
		SortOrder                                                  int
		CreatedAt, UpdatedAt                                       time.Time
		DeletedAt                                                  *time.Time
	}
	importVersion struct {
		ID, Document, Title, FileID, Via, ContentHash string
		Markdown, Summary                             *string
		Version                                       int
		Author                                        int64
		AIMade                                        bool
		RestoredFrom                                  *int
		CreatedAt                                     time.Time
	}
	importTag  struct{ Document, Tag string }
	importLink struct {
		ID, Source, Target, TargetTitle, Kind string
		Label                                 *string
		CreatedAt                             time.Time
	}
	importPin struct {
		User      int64
		Document  string
		CreatedAt time.Time
	}
	importReading struct {
		User      int64
		Document  string
		Progress  int
		Anchor    *string
		UpdatedAt time.Time
	}
	importMemoryUndo struct {
		TokenHash, Document, Action, Line string
		User                              int64
		PreviousVersion                   *int
		WrittenVersion                    int
		ExpiresAt, CreatedAt              time.Time
		UsedAt                            *time.Time
	}
	importMemorySetting struct {
		User              int64
		Paused, Sensitive bool
	}
	importShareLink struct {
		ID, Document, TokenHash, Last4 string
		CreatedBy                      int64
		ExpiresAt, RevokedAt           *time.Time
		// RevokedByImport: live before, revoked by the import (at
		// ImportPolicy.At) because it would open more afterwards.
		RevokedByImport bool
		CreatedAt       time.Time
	}
	importFile struct {
		ID, Document, Name, MIME, SHA256 string
		Owner                            int64
		Size                             int64
		CreatedAt                        time.Time
		// Source is the legacy storage key, or the image path of an
		// article image (Image true).
		Source string
		Image  bool
	}
	importArticleImage struct{ Document, Path, FileID string }
)

// importPlan is the whole import, row by row, with what the owner reviews.
type importPlan struct {
	collections    []importCollection
	documents      []importDocument
	versions       []importVersion
	tags           []importTag
	links          []importLink
	pins           []importPin
	reading        []importReading
	memoryUndos    []importMemoryUndo
	memorySettings []importMemorySetting
	shareLinks     []importShareLink
	files          []importFile
	articleImages  []importArticleImage
	summary        ImportSummary
	review         ImportReview
}

// ImportSummary is what an import makes, in counts only: no title, no text.
type ImportSummary struct {
	Accounts struct {
		Matched int `json:"matched"`
		// Unused accounts have nothing to import and no chat account.
		Unused             int `json:"unused"`
		SystemDocuments    int `json:"system_documents"`
		SystemVersionsEdit int `json:"system_versions"`
	} `json:"accounts"`
	// Documents by scope, then public / not public / trash.
	Documents map[string]map[string]int `json:"documents"`
	// LegacyStatus counts the documents by their previous status and
	// whether they were hidden (directly or by their Space).
	LegacyStatus map[string]int `json:"legacy_status"`
	// Demoted were public there and are not public here (hidden, or in a
	// hidden Space); KeptPublic of those the owner approved.
	Demoted    int `json:"demoted"`
	KeptPublic int `json:"kept_public"`
	// JourneysAsNotes: journeys (not moved) become notes.
	JourneysAsNotes int `json:"journeys_as_notes"`
	ShareLinks      struct {
		Total   int `json:"total"`
		Live    int `json:"live"`
		Opening int `json:"opening_before"`
		Revoked int `json:"revoked_by_import"`
		Kept    int `json:"kept_by_approval"`
	} `json:"share_links"`
	Images struct {
		// Paths are the distinct image addresses under LegacyImagePrefix
		// the documents use; Files the copies stored (one per document).
		PathsLatest int `json:"paths_latest"`
		PathsAny    int `json:"paths_any"`
		Files       int `json:"files"`
		// MissingOld: addresses only older versions use that the build
		// no longer has (left as written, no file).
		MissingOld int `json:"missing_old"`
		// Sources counts every image reference by kind (content-img,
		// other-relative, external, data), in the latest versions and in
		// older ones.
		SourcesLatest map[string]int `json:"sources_latest"`
		SourcesOlder  map[string]int `json:"sources_older"`
	} `json:"images"`
	// Rows are the rows written per table, Hashes the SHA-256 of their
	// canonical lines (equal on a second run of the same snapshot).
	Rows   map[string]int    `json:"rows"`
	Hashes map[string]string `json:"hashes"`
	// NotMoved are the source rows nothing is imported from, and what is
	// left out of the rows that are imported.
	NotMoved map[string]int `json:"not_moved"`
}

// ImportReview is what the owner reads before approving: titles of public
// documents that stop being public, links the import revokes, and the items
// that are not moved. It may hold private titles (relations of drafts) and
// is never written into a repository.
type ImportReview struct {
	Demoted        []ReviewDocument `json:"demoted"`
	RevokedLinks   []ReviewLink     `json:"revoked_links"`
	KeptLinks      []ReviewLink     `json:"kept_links"`
	Relations      []ReviewRelation `json:"relations"`
	JourneysAsNote []ReviewDocument `json:"journeys_as_notes"`
	// ExternalImagesOlder: hosts of images only older versions use, with
	// how many references; not downloaded.
	ExternalImagesOlder map[string]int `json:"external_images_older"`
}

// ReviewDocument names a document and why it is listed.
type ReviewDocument struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Reason string `json:"reason"`
}

// ReviewLink names a share link (never its token) and why it is listed.
type ReviewLink struct {
	ID         string `json:"id"`
	DocumentID string `json:"document_id"`
	Last4      string `json:"last4"`
	Reason     string `json:"reason"`
}

// ReviewRelation is a relation kept as it was.
type ReviewRelation struct {
	ID          string `json:"id"`
	SourceID    string `json:"source_id"`
	SourceTitle string `json:"source_title"`
	TargetID    string `json:"target_id"`
	TargetTitle string `json:"target_title"`
	Label       string `json:"label"`
}

// derivedUUID is a UUID made from parts, the same on every run (a row the
// import adds that has no UUID of its own in the source).
func derivedUUID(parts ...string) string {
	h := sha256.Sum256([]byte("kb import\n" + strings.Join(parts, "\n")))
	b := h[:16]
	b[6] = b[6]&0x0f | 0x50
	b[8] = b[8]&0x3f | 0x80
	x := hex.EncodeToString(b)
	return x[:8] + "-" + x[8:12] + "-" + x[12:16] + "-" + x[16:20] + "-" + x[20:]
}

var (
	legacyImageRef  = regexp.MustCompile(`/content-img/[^\s)"'<>]+`)
	markdownImages  = regexp.MustCompile(`!\[[^\]]*\]\(\s*<?([^\s)>]+)`)
	htmlImageSource = regexp.MustCompile(`(?i)<img[^>]*\ssrc\s*=\s*["']([^"']+)`)
	externalHost    = regexp.MustCompile(`^(?i)https?://([^/?#]+)`)
)

// imageSources returns the image addresses markdown shows.
func imageSources(markdown string) []string {
	var out []string
	for _, m := range markdownImages.FindAllStringSubmatch(markdown, -1) {
		out = append(out, m[1])
	}
	for _, m := range htmlImageSource.FindAllStringSubmatch(markdown, -1) {
		out = append(out, m[1])
	}
	return out
}

func imageSourceKind(src string) string {
	switch {
	case strings.HasPrefix(src, LegacyImagePrefix):
		return "content-img"
	case externalHost.MatchString(src) || strings.HasPrefix(src, "//"):
		return "external"
	case strings.HasPrefix(strings.ToLower(src), "data:"):
		return "data"
	default:
		return "other-relative"
	}
}

// legacyKinds maps the previous document types to the chat's kinds: a
// journey is not moved as one and becomes a note.
var legacyKinds = map[string]string{"lab": "lab", "note": "note", "process": "process", "office": "office", "web": "web", "journey": "note"}

var legacyVia = []string{"editor", "api", "import", "restore", "translation"}

// planImport works out every row of the import. accounts maps the IdP sub of
// each chat account that may receive documents to its user id.
func planImport(snap *LegacySnapshot, accounts map[string]int64, pol ImportPolicy) (*importPlan, error) {
	snap.normalize()
	p := &importPlan{}
	sum := &p.summary
	sum.Documents = map[string]map[string]int{}
	sum.LegacyStatus = map[string]int{}
	sum.Images.SourcesLatest = map[string]int{}
	sum.Images.SourcesOlder = map[string]int{}
	sum.NotMoved = map[string]int{}
	p.review.ExternalImagesOlder = map[string]int{}
	for k, v := range snap.NotMoved {
		sum.NotMoved[k] = v
	}
	if pol.At.IsZero() {
		return nil, errors.New("kb: import policy has no time")
	}

	// Accounts: by sub only. The system account's documents go to the owner.
	users := map[string]LegacyUser{}
	for _, u := range snap.Users {
		users[u.ID] = u
	}
	used := map[string]bool{}
	mark := func(id string) {
		if id != "" {
			used[id] = true
		}
	}
	for _, d := range snap.Documents {
		mark(d.AuthorID)
	}
	for _, v := range snap.Versions {
		mark(v.EditorID)
	}
	for _, f := range snap.Files {
		mark(f.OwnerID)
	}
	for _, l := range snap.ShareLinks {
		mark(l.CreatedBy)
	}
	for _, r := range snap.Reading {
		mark(r.UserID)
	}
	for _, f := range snap.Favorites {
		mark(f.UserID)
	}
	for _, m := range snap.MemoryUndos {
		mark(m.UserID)
	}
	for _, s := range snap.Spaces {
		mark(s.OwnerID)
	}
	owner, ownerFound := accounts[pol.OwnerSub]
	chatOf := map[string]int64{}
	var systemID string
	for _, u := range snap.Users {
		if !used[u.ID] {
			sum.Accounts.Unused++
			continue
		}
		if u.Sub == LegacySystemSub {
			systemID = u.ID
			continue
		}
		id, ok := accounts[u.Sub]
		if !ok || u.Gone {
			return nil, stop("account %s of the previous knowledge base has no active chat account with the same sub", u.ID)
		}
		chatOf[u.ID] = id
		sum.Accounts.Matched++
	}
	for id := range used {
		if _, ok := users[id]; !ok {
			return nil, stop("rows refer to account %s, which the snapshot does not hold", id)
		}
	}
	if systemID != "" || len(snap.Spaces) > 0 {
		if pol.OwnerSub == "" || !ownerFound {
			return nil, stop("the owner's sub is not given or has no active chat account")
		}
	}
	if systemID != "" {
		chatOf[systemID] = owner
	}
	account := func(legacy string) int64 { return chatOf[legacy] }

	spaces := map[string]LegacySpace{}
	for _, s := range snap.Spaces {
		spaces[s.ID] = s
	}
	collections := map[string]LegacyCollection{}
	for _, c := range snap.Collections {
		if _, ok := spaces[c.SpaceID]; !ok {
			return nil, stop("collection %s is in an unknown Space", c.ID)
		}
		if c.Purpose != "" && c.Purpose != "memory" {
			return nil, stop("collection %s has the unknown purpose %q", c.ID, c.Purpose)
		}
		collections[c.ID] = c
	}
	docs := map[string]LegacyDocument{}
	for _, d := range snap.Documents {
		docs[d.ID] = d
	}

	// The system account: exactly its published texts, nothing else.
	if systemID != "" {
		n := 0
		for _, d := range snap.Documents {
			if d.AuthorID != systemID {
				continue
			}
			n++
			sp := spaces[d.SpaceID]
			if d.Status != "approved" || d.Hidden || sp.Hidden || sp.Personal || d.DeletedAt != nil {
				return nil, stop("the system account holds a document that is not published (%s)", d.ID)
			}
		}
		if n != LegacySystemDocuments {
			return nil, stop("the system account holds %d documents, not %d", n, LegacySystemDocuments)
		}
		sum.Accounts.SystemDocuments = n
		for _, v := range snap.Versions {
			if v.EditorID == systemID {
				sum.Accounts.SystemVersionsEdit++
			}
		}
	}

	keepPublic := setOf(pol.KeepPublic)
	keepLinks := setOf(pol.KeepLinks)

	// Collections: only the memory collections come, at the top level, one
	// per owner who places documents in its Space (the first owner keeps the
	// source UUID). People's own collections are no longer made (ADR 0044):
	// a document in a collection of another kind is tagged with its name,
	// and a document of a public Space with the Space's name, the nearest
	// first, as migration 0022 turned existing ones into tags.
	owners := map[string][]int64{} // Space -> owners placing documents there
	addOwner := func(space string, o int64) {
		if !slices.Contains(owners[space], o) {
			owners[space] = append(owners[space], o)
		}
	}
	for _, s := range snap.Spaces {
		if s.Personal {
			if s.OwnerID == "" {
				return nil, stop("personal Space %s has no owner", s.ID)
			}
			addOwner(s.ID, account(s.OwnerID))
		} else {
			addOwner(s.ID, owner)
		}
	}
	for _, d := range snap.Documents {
		sp, ok := spaces[d.SpaceID]
		if !ok {
			return nil, stop("document %s is in an unknown Space", d.ID)
		}
		if sp.Personal && sp.OwnerID != d.AuthorID && (d.AuthorID != systemID || account(sp.OwnerID) != owner) {
			return nil, stop("document %s is in the personal Space of another account", d.ID)
		}
		addOwner(d.SpaceID, account(d.AuthorID))
	}
	spaceTag := map[string]string{} // public Space -> its name as a tag
	for _, s := range snap.Spaces {
		name, err := collectionName(s.Name, "Space", s.ID)
		if err != nil {
			return nil, err
		}
		if !s.Personal {
			spaceTag[s.ID] = TagOf(name)
		}
	}
	collectionTag := map[string]string{}   // collection (not memory) -> its name as a tag
	collectionOf := map[[2]string]string{} // (memory collection, owner) -> id
	for _, c := range snap.Collections {
		s := spaces[c.SpaceID]
		name, err := collectionName(c.Name, "collection", c.ID)
		if err != nil {
			return nil, err
		}
		if c.Purpose != "memory" {
			collectionTag[c.ID] = TagOf(name)
			continue
		}
		os := owners[s.ID]
		slices.Sort(os)
		first := os[0]
		if !s.Personal {
			first = owner
		}
		for _, o := range os {
			ok := strconv.FormatInt(o, 10)
			id := c.ID
			if o != first {
				id = derivedUUID("collection", c.ID, ok)
			}
			collectionOf[[2]string{c.ID, ok}] = id
			p.collections = append(p.collections, importCollection{ID: id, Owner: o, Name: name,
				Purpose: c.Purpose, SortOrder: c.SortOrder, CreatedAt: c.CreatedAt})
		}
	}
	memoryOwners := map[int64]bool{}
	for _, c := range p.collections {
		if c.Purpose == "memory" {
			if memoryOwners[c.Owner] {
				return nil, stop("account %d would have two memory collections", c.Owner)
			}
			memoryOwners[c.Owner] = true
		}
	}

	// Documents.
	for _, d := range snap.Documents {
		sp := spaces[d.SpaceID]
		o := account(d.AuthorID)
		ok := strconv.FormatInt(o, 10)
		kind, known := legacyKinds[d.Type]
		if !known {
			return nil, stop("document %s has the unknown type %q", d.ID, d.Type)
		}
		if d.Lang != "vi" && d.Lang != "en" {
			return nil, stop("document %s has the unknown language %q", d.ID, d.Lang)
		}
		if !utf8.ValidString(d.Title) || utf8.RuneCountInString(d.Title) > MaxTitleChars {
			return nil, stop("document %s has a title longer than %d characters", d.ID, MaxTitleChars)
		}
		collection := ""
		var placeTags []string
		if d.CollectionID != "" {
			c, found := collections[d.CollectionID]
			if !found || c.SpaceID != d.SpaceID {
				return nil, stop("document %s is in a collection of another Space", d.ID)
			}
			if c.Purpose == "memory" {
				collection = collectionOf[[2]string{d.CollectionID, ok}]
			} else {
				placeTags = append(placeTags, collectionTag[d.CollectionID])
			}
		}
		if !sp.Personal && collection == "" {
			placeTags = append(placeTags, spaceTag[sp.ID])
		}
		scope := string(ScopeLibrary)
		if sp.Personal {
			scope = string(ScopePersonal)
		}
		wasPublic := d.Status == "approved" && !d.Hidden && !sp.Hidden
		public := wasPublic
		hiddenPublic := d.Status == "approved" && (d.Hidden || sp.Hidden)
		statusKey := d.Status
		if hiddenPublic {
			statusKey += "+hidden"
		}
		sum.LegacyStatus[statusKey]++
		if hiddenPublic {
			reason := "hidden"
			if sp.Hidden {
				reason = "hidden-space"
			}
			if d.DeletedAt == nil {
				sum.Demoted++
				p.review.Demoted = append(p.review.Demoted, ReviewDocument{ID: d.ID, Title: d.Title, Reason: reason})
			}
			if keepPublic[d.ID] {
				public = true
				sum.KeptPublic++
				delete(keepPublic, d.ID)
			}
		}
		if d.Type == "journey" {
			sum.JourneysAsNotes++
			p.review.JourneysAsNote = append(p.review.JourneysAsNote, ReviewDocument{ID: d.ID, Title: d.Title, Reason: "journey"})
		}
		p.documents = append(p.documents, importDocument{
			ID: d.ID, Owner: o, Scope: scope, Collection: collection, Title: d.Title, Kind: kind, Lang: d.Lang,
			TranslationGroup: d.TranslationGroupID, Public: public, Indexable: wasPublic, SortOrder: d.SortOrder,
			CreatedAt: d.CreatedAt, UpdatedAt: d.UpdatedAt, DeletedAt: d.DeletedAt,
		})
		state := "not-public"
		switch {
		case d.DeletedAt != nil:
			state = "trash"
		case public:
			state = "public"
		}
		if sum.Documents[scope] == nil {
			sum.Documents[scope] = map[string]int{}
		}
		sum.Documents[scope][state]++
		seen := map[string]bool{}
		for _, t := range d.Tags {
			if t == "" || utf8.RuneCountInString(t) > MaxTagChars {
				return nil, stop("document %s has a tag out of bounds", d.ID)
			}
			seen[strings.ToLower(t)] = true
			p.tags = append(p.tags, importTag{Document: d.ID, Tag: t})
		}
		for _, t := range placeTags {
			if t == "" || seen[strings.ToLower(t)] || len(seen) >= MaxTags {
				continue
			}
			seen[strings.ToLower(t)] = true
			p.tags = append(p.tags, importTag{Document: d.ID, Tag: t})
		}
	}
	if len(keepPublic) > 0 {
		return nil, stop("%d approved documents are not hidden public documents of this snapshot", len(keepPublic))
	}

	// Files (their UUIDs kept), then versions.
	files := map[string]LegacyFile{}
	for _, f := range snap.Files {
		if _, ok := canonicalUUID(f.ID); !ok || !sha256Pattern.MatchString(f.SHA256) {
			return nil, stop("file %s has no UUID or SHA-256", f.ID)
		}
		if f.DocumentID != "" {
			if _, ok := docs[f.DocumentID]; !ok {
				return nil, stop("file %s belongs to an unknown document", f.ID)
			}
		}
		files[f.ID] = f
		p.files = append(p.files, importFile{ID: f.ID, Owner: account(f.OwnerID), Document: f.DocumentID, Name: f.Name,
			MIME: f.MIME, SHA256: f.SHA256, Size: f.Size, CreatedAt: f.CreatedAt, Source: f.StorageKey})
	}
	latest := map[string]LegacyVersion{}
	for _, v := range snap.Versions {
		d, ok := docs[v.DocumentID]
		if !ok {
			return nil, stop("version %s belongs to an unknown document", v.ID)
		}
		if !slices.Contains(legacyVia, v.Via) {
			return nil, stop("version %s was saved through the unknown way %q", v.ID, v.Via)
		}
		if v.Markdown == nil && v.FileID == "" {
			return nil, stop("version %s has neither text nor file", v.ID)
		}
		hash := ""
		if v.FileID != "" {
			f, ok := files[v.FileID]
			if !ok {
				return nil, stop("version %s refers to an unknown file", v.ID)
			}
			hash = f.SHA256
		} else {
			hash = contentHash(*v.Markdown)
		}
		if !v.UpdatedAt.Equal(v.CreatedAt) {
			sum.NotMoved["version_updated_at"]++
		}
		if l, ok := latest[v.DocumentID]; !ok || v.Version > l.Version {
			latest[v.DocumentID] = v
		}
		p.versions = append(p.versions, importVersion{
			ID: v.ID, Document: v.DocumentID, Version: v.Version, Title: d.Title, Markdown: v.Markdown, FileID: v.FileID,
			Author: account(v.EditorID), Via: v.Via, AIMade: v.AIMade, Summary: v.Summary, RestoredFrom: v.RestoredFrom,
			ContentHash: hash, CreatedAt: v.CreatedAt,
		})
	}
	for _, d := range snap.Documents {
		if _, ok := latest[d.ID]; !ok {
			return nil, stop("document %s has no version", d.ID)
		}
	}

	// Article images: one copy per document and address, for every version
	// that shows it. An address the latest version shows must be in the
	// build; an external image in a latest version stops the import.
	images := map[string]LegacyImage{}
	for _, im := range snap.Images {
		images[im.Path] = im
	}
	pathsLatest, pathsAny := map[string]bool{}, map[string]bool{}
	missingOld := map[string]bool{}
	for _, v := range snap.Versions {
		if v.Markdown == nil {
			continue
		}
		isLatest := latest[v.DocumentID].ID == v.ID
		for _, src := range imageSources(*v.Markdown) {
			kind := imageSourceKind(src)
			if isLatest {
				sum.Images.SourcesLatest[kind]++
				if kind == "external" {
					return nil, stop("the latest version of document %s shows an image from another site", v.DocumentID)
				}
			} else {
				sum.Images.SourcesOlder[kind]++
				if kind == "external" {
					host := strings.TrimPrefix(src, "//")
					if m := externalHost.FindStringSubmatch(src); m != nil {
						host = m[1]
					}
					host, _, _ = strings.Cut(host, "/")
					p.review.ExternalImagesOlder[strings.ToLower(host)]++
				}
			}
		}
		for _, path := range legacyImageRef.FindAllString(*v.Markdown, -1) {
			pathsAny[path] = true
			if isLatest {
				pathsLatest[path] = true
			}
		}
	}
	type docPath struct{ doc, path string }
	wanted := map[docPath]bool{}
	for _, v := range snap.Versions {
		if v.Markdown == nil {
			continue
		}
		isLatest := latest[v.DocumentID].ID == v.ID
		for _, path := range legacyImageRef.FindAllString(*v.Markdown, -1) {
			if _, ok := images[path]; !ok {
				if isLatest {
					return nil, stop("the latest version of document %s shows %s, which the web build does not have", v.DocumentID, path)
				}
				missingOld[path] = true
				continue
			}
			wanted[docPath{v.DocumentID, path}] = true
		}
	}
	keys := make([]docPath, 0, len(wanted))
	for k := range wanted {
		keys = append(keys, k)
	}
	slices.SortFunc(keys, func(a, b docPath) int { return cmp.Or(cmp.Compare(a.doc, b.doc), cmp.Compare(a.path, b.path)) })
	for _, k := range keys {
		d := docs[k.doc]
		im := images[k.path]
		id := derivedUUID("article image", k.doc, k.path)
		name := k.path[strings.LastIndex(k.path, "/")+1:]
		p.files = append(p.files, importFile{ID: id, Owner: account(d.AuthorID), Document: k.doc, Name: name,
			SHA256: im.SHA256, Size: im.Size, CreatedAt: d.CreatedAt, Source: k.path, Image: true})
		p.articleImages = append(p.articleImages, importArticleImage{Document: k.doc, Path: k.path, FileID: id})
	}
	sum.Images.PathsLatest, sum.Images.PathsAny, sum.Images.Files, sum.Images.MissingOld = len(pathsLatest), len(pathsAny), len(keys), len(missingOld)

	// Links: each [[ ]] link keeps its target and gets the text that names
	// it in the latest version of its source.
	for _, l := range snap.Links {
		src, okS := docs[l.SourceID]
		dst, okT := docs[l.TargetID]
		if !okS || !okT {
			return nil, stop("link %s joins an unknown document", l.ID)
		}
		if l.Kind != "wikilink" && l.Kind != "relation" {
			return nil, stop("link %s is of the unknown kind %q", l.ID, l.Kind)
		}
		title := ""
		if l.Kind == "wikilink" {
			title = writtenTitle(latest[l.SourceID], dst, src.Lang)
		} else {
			label := ""
			if l.Label != nil {
				label = *l.Label
			}
			p.review.Relations = append(p.review.Relations, ReviewRelation{ID: l.ID, SourceID: src.ID, SourceTitle: src.Title,
				TargetID: dst.ID, TargetTitle: dst.Title, Label: label})
		}
		p.links = append(p.links, importLink{ID: l.ID, Source: l.SourceID, Target: l.TargetID, TargetTitle: title,
			Kind: l.Kind, Label: l.Label, CreatedAt: l.CreatedAt})
	}

	// Share links: a link that opens after the import but did not before
	// is revoked, unless the owner approved it.
	publicNow := map[string]bool{}
	for _, d := range p.documents {
		publicNow[d.ID] = d.Public
	}
	for _, l := range snap.ShareLinks {
		d, ok := docs[l.DocumentID]
		if !ok {
			return nil, stop("share link %s belongs to an unknown document", l.ID)
		}
		if !sha256Pattern.MatchString(l.TokenHash) {
			return nil, stop("share link %s has no SHA-256 token hash", l.ID)
		}
		sp := spaces[d.SpaceID]
		sum.ShareLinks.Total++
		row := importShareLink{ID: l.ID, Document: l.DocumentID, TokenHash: l.TokenHash, Last4: l.Last4,
			CreatedBy: account(l.CreatedBy), ExpiresAt: l.ExpiresAt, RevokedAt: l.RevokedAt, CreatedAt: l.CreatedAt}
		live := l.RevokedAt == nil && (l.ExpiresAt == nil || l.ExpiresAt.After(pol.At))
		if live {
			sum.ShareLinks.Live++
			before := d.DeletedAt == nil && !sp.Hidden && d.Status == "approved" && !d.Hidden
			after := d.DeletedAt == nil
			if before {
				sum.ShareLinks.Opening++
			}
			rl := ReviewLink{ID: l.ID, DocumentID: l.DocumentID, Last4: l.Last4}
			switch {
			case before || !after:
				// Opens the same or less.
			case keepLinks[l.ID]:
				sum.ShareLinks.Kept++
				rl.Reason = "approved by the owner"
				p.review.KeptLinks = append(p.review.KeptLinks, rl)
				delete(keepLinks, l.ID)
			default:
				row.RevokedByImport = true
				sum.ShareLinks.Revoked++
				rl.Reason = linkReason(d, sp, publicNow[d.ID])
				p.review.RevokedLinks = append(p.review.RevokedLinks, rl)
			}
		}
		p.shareLinks = append(p.shareLinks, row)
	}
	if len(keepLinks) > 0 {
		return nil, stop("%d approved share links would not open more after the import", len(keepLinks))
	}

	// What each user keeps of their reading and memory.
	for _, r := range snap.Reading {
		if _, ok := docs[r.DocumentID]; !ok || r.Progress < 0 || r.Progress > 100 {
			return nil, stop("reading position of %s is out of bounds", r.DocumentID)
		}
		p.reading = append(p.reading, importReading{User: account(r.UserID), Document: r.DocumentID, Progress: r.Progress,
			Anchor: r.Anchor, UpdatedAt: r.UpdatedAt})
	}
	for _, f := range snap.Favorites {
		if _, ok := docs[f.DocumentID]; !ok {
			return nil, stop("a favorite refers to the unknown document %s", f.DocumentID)
		}
		p.pins = append(p.pins, importPin{User: account(f.UserID), Document: f.DocumentID, CreatedAt: f.CreatedAt})
	}
	for _, m := range snap.MemoryUndos {
		if _, ok := docs[m.DocumentID]; !ok || (m.Action != "created" && m.Action != "appended") || !sha256Pattern.MatchString(m.TokenHash) {
			return nil, stop("memory undo of %s is out of bounds", m.DocumentID)
		}
		p.memoryUndos = append(p.memoryUndos, importMemoryUndo{TokenHash: m.TokenHash, User: account(m.UserID), Document: m.DocumentID,
			Action: m.Action, PreviousVersion: m.PreviousVersion, WrittenVersion: m.WrittenVersion, Line: m.Line,
			ExpiresAt: m.ExpiresAt, UsedAt: m.UsedAt, CreatedAt: m.CreatedAt})
	}
	for _, u := range snap.Users {
		if id, ok := chatOf[u.ID]; ok && u.ID != systemID && (u.MemoryPaused || u.MemorySensitive) {
			p.memorySettings = append(p.memorySettings, importMemorySetting{User: id, Paused: u.MemoryPaused, Sensitive: u.MemorySensitive})
		}
	}

	p.sortRows()
	sum.Rows, sum.Hashes = p.tableHashes()
	return p, nil
}

var sha256Pattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

func setOf(ids []string) map[string]bool {
	out := map[string]bool{}
	for _, id := range ids {
		if c, ok := canonicalUUID(id); ok {
			out[c] = true
		} else {
			out[id] = true
		}
	}
	return out
}

func collectionName(name, what, id string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" || !utf8.ValidString(name) || utf8.RuneCountInString(name) > 200 {
		return "", stop("%s %s has no name of 1 to 200 characters", what, id)
	}
	return name, nil
}

func linkReason(d LegacyDocument, sp LegacySpace, publicAfter bool) string {
	switch {
	case sp.Hidden:
		return "the document's Space was hidden"
	case d.Hidden:
		return "the document was hidden"
	case d.Status != "approved" && publicAfter:
		return "the document was not published"
	default:
		return "the document was not published; a secret link would open it"
	}
}

// writtenTitle is the text between [[ and ]] that names target in the
// latest version of a link's source: the same title (case and diacritics
// aside), or one whose words the title holds whole. Without one (the text
// changed since), the target's title.
func writtenTitle(source LegacyVersion, target LegacyDocument, lang string) string {
	if source.Markdown != nil {
		cand := []linkCandidate{{id: target.ID, title: target.Title, lang: target.Lang}}
		for _, t := range linkedTitles(*source.Markdown) {
			if id, ok := canonicalUUID(t); ok && id == target.ID {
				return t
			}
			if vifold.Fold(t) == vifold.Fold(target.Title) {
				return t
			}
		}
		for _, t := range linkedTitles(*source.Markdown) {
			if _, ok := bestTarget(t, cand, lang); ok {
				return t
			}
		}
	}
	return target.Title
}

func (p *importPlan) sortRows() {
	slices.SortFunc(p.collections, func(a, b importCollection) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(p.documents, func(a, b importDocument) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(p.versions, func(a, b importVersion) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(p.tags, func(a, b importTag) int {
		return cmp.Or(cmp.Compare(a.Document, b.Document), cmp.Compare(a.Tag, b.Tag))
	})
	slices.SortFunc(p.links, func(a, b importLink) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(p.pins, func(a, b importPin) int {
		return cmp.Or(cmp.Compare(a.User, b.User), cmp.Compare(a.Document, b.Document))
	})
	slices.SortFunc(p.reading, func(a, b importReading) int {
		return cmp.Or(cmp.Compare(a.User, b.User), cmp.Compare(a.Document, b.Document))
	})
	slices.SortFunc(p.memoryUndos, func(a, b importMemoryUndo) int { return cmp.Compare(a.TokenHash, b.TokenHash) })
	slices.SortFunc(p.memorySettings, func(a, b importMemorySetting) int { return cmp.Compare(a.User, b.User) })
	slices.SortFunc(p.shareLinks, func(a, b importShareLink) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(p.files, func(a, b importFile) int { return cmp.Compare(a.ID, b.ID) })
	slices.SortFunc(p.articleImages, func(a, b importArticleImage) int {
		return cmp.Or(cmp.Compare(a.Document, b.Document), cmp.Compare(a.Path, b.Path))
	})
}

// Canonical lines: one per row, the same whether the row comes from the
// plan or is read back from the database. Text is quoted, a missing value
// is "-", and Markdown is its SHA-256 (no text ever leaves in a report).
func ql(s string) string { return strconv.Quote(s) }
func qtime(t time.Time) string {
	return t.UTC().Format(time.RFC3339Nano)
}
func qptime(t *time.Time) string {
	if t == nil {
		return "-"
	}
	return qtime(*t)
}
func qpstr(s *string) string {
	if s == nil {
		return "-"
	}
	return ql(*s)
}
func qpint(n *int) string {
	if n == nil {
		return "-"
	}
	return strconv.Itoa(*n)
}
func qmd(s *string) string {
	if s == nil {
		return "-"
	}
	return contentHash(*s)
}

func (c importCollection) line() string {
	return strings.Join([]string{c.ID, strconv.FormatInt(c.Owner, 10), c.Parent, ql(c.Name), strconv.Itoa(c.SortOrder), c.Purpose, qtime(c.CreatedAt)}, "|")
}
func (d importDocument) line() string {
	return strings.Join([]string{d.ID, strconv.FormatInt(d.Owner, 10), d.Scope, d.Collection, ql(d.Title), d.Kind, d.Lang, d.TranslationGroup,
		strconv.FormatBool(d.Public), strconv.FormatBool(d.Indexable), strconv.Itoa(d.SortOrder), qtime(d.CreatedAt), qtime(d.UpdatedAt), qptime(d.DeletedAt)}, "|")
}
func (v importVersion) line() string {
	return strings.Join([]string{v.ID, v.Document, strconv.Itoa(v.Version), ql(v.Title), qmd(v.Markdown), v.FileID, strconv.FormatInt(v.Author, 10),
		v.Via, strconv.FormatBool(v.AIMade), qpstr(v.Summary), qpint(v.RestoredFrom), v.ContentHash, qtime(v.CreatedAt)}, "|")
}
func (t importTag) line() string { return t.Document + "|" + ql(t.Tag) }
func (l importLink) line() string {
	return strings.Join([]string{l.ID, l.Source, l.Target, ql(l.TargetTitle), l.Kind, qpstr(l.Label), qtime(l.CreatedAt)}, "|")
}
func (p importPin) line() string {
	return strings.Join([]string{strconv.FormatInt(p.User, 10), p.Document, qtime(p.CreatedAt)}, "|")
}
func (r importReading) line() string {
	return strings.Join([]string{strconv.FormatInt(r.User, 10), r.Document, strconv.Itoa(r.Progress), qpstr(r.Anchor), qtime(r.UpdatedAt)}, "|")
}
func (m importMemoryUndo) line() string {
	return strings.Join([]string{m.TokenHash, strconv.FormatInt(m.User, 10), m.Document, m.Action, qpint(m.PreviousVersion),
		strconv.Itoa(m.WrittenVersion), contentHash(m.Line), qtime(m.ExpiresAt), qptime(m.UsedAt), qtime(m.CreatedAt)}, "|")
}
func (m importMemorySetting) line() string {
	return strings.Join([]string{strconv.FormatInt(m.User, 10), strconv.FormatBool(m.Paused), strconv.FormatBool(m.Sensitive)}, "|")
}
func (l importShareLink) line() string {
	revoked := qptime(l.RevokedAt)
	if l.RevokedByImport {
		revoked = "import"
	}
	return strings.Join([]string{l.ID, l.Document, l.TokenHash, ql(l.Last4), strconv.FormatInt(l.CreatedBy, 10), qptime(l.ExpiresAt), revoked, qtime(l.CreatedAt)}, "|")
}
func (f importFile) line() string {
	return strings.Join([]string{f.ID, strconv.FormatInt(f.Owner, 10), f.Document, ql(f.Name), f.SHA256, strconv.FormatInt(f.Size, 10), qtime(f.CreatedAt)}, "|")
}
func (a importArticleImage) line() string { return a.Document + "|" + ql(a.Path) + "|" + a.FileID }

// importTables are the tables of an import in the order of the report.
var importTables = []string{"collections", "documents", "versions", "tags", "links", "pins", "reading_progress",
	"memory_undos", "memory_settings", "share_links", "files", "article_images"}

// tableLines returns the canonical lines of each table, in row order.
func (p *importPlan) tableLines() map[string][]string {
	out := map[string][]string{}
	add := func(table string, line string) { out[table] = append(out[table], line) }
	for _, r := range p.collections {
		add("collections", r.line())
	}
	for _, r := range p.documents {
		add("documents", r.line())
	}
	for _, r := range p.versions {
		add("versions", r.line())
	}
	for _, r := range p.tags {
		add("tags", r.line())
	}
	for _, r := range p.links {
		add("links", r.line())
	}
	for _, r := range p.pins {
		add("pins", r.line())
	}
	for _, r := range p.reading {
		add("reading_progress", r.line())
	}
	for _, r := range p.memoryUndos {
		add("memory_undos", r.line())
	}
	for _, r := range p.memorySettings {
		add("memory_settings", r.line())
	}
	for _, r := range p.shareLinks {
		add("share_links", r.line())
	}
	for _, r := range p.files {
		add("files", r.line())
	}
	for _, r := range p.articleImages {
		add("article_images", r.line())
	}
	return out
}

func hashLines(lines []string) string {
	sorted := slices.Clone(lines)
	slices.Sort(sorted)
	h := sha256.New()
	for _, l := range sorted {
		h.Write([]byte(l))
		h.Write([]byte{'\n'})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (p *importPlan) tableHashes() (map[string]int, map[string]string) {
	lines := p.tableLines()
	rows, hashes := map[string]int{}, map[string]string{}
	for _, t := range importTables {
		rows[t] = len(lines[t])
		hashes[t] = hashLines(lines[t])
	}
	return rows, hashes
}
