package kb

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// The weekly digest and pattern notes of the Architecture menu (migration
// 0020): once a week the reader machine reads the week's kept news
// (ArchItemsRecent, through kb_arch_items_recent), has its AI write a digest
// and up to ArchNotesMax pattern notes, and hands them back
// (SaveArchNotes, through kb_arch_notes_save). They are ordinary private
// notes of the owner in a collection «Kiến trúc» (made on first use), so the
// normal search and AI sessions find them; each is AI-made. The digest of a
// week and the note of a topic are one document each: written again, they
// get a new version (the older text stays restorable). A document the owner
// sent to the trash, hid from AI or shared is left as it is (skipped); a
// text holding a secret is not kept. The web shows the latest digest and the
// notes (ArchNotes).

// Bounds of the digest and notes.
const (
	// ArchRecentMax is the most items one ArchItemsRecent call returns.
	ArchRecentMax = 80
	// ArchNotesMax is the most pattern notes one SaveArchNotes call carries.
	ArchNotesMax = 5
	// ArchNoteBodyMax bounds the Markdown of a digest or note.
	ArchNoteBodyMax = 20_000
	// ArchNoteKeyMax bounds a pattern note's topic key.
	ArchNoteKeyMax = 60
	// ArchDigestTag and ArchPatternTag tag the digests and the notes.
	ArchDigestTag  = "kien-truc-tuan"
	ArchPatternTag = "mau-kien-truc"
	// ArchNotesCollectionName names the collection made on first use.
	ArchNotesCollectionName = "Kiến trúc"

	archNotesListMax  = 50
	archExcerptMax    = 400
	archNoteDigest    = "digest"
	archNotePattern   = "pattern"
	archNoteCreated   = "created"
	archNoteUpdated   = "updated"
	archNoteUnchanged = "unchanged"
	archNoteSkipped   = "skipped"
)

var (
	archWeekPattern    = regexp.MustCompile(`^[0-9]{4}-W(0[1-9]|[1-4][0-9]|5[0-3])$`)
	archNoteKeyPattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
)

// ArchRecentItem is an item kept lately, as the weekly writer reads it.
type ArchRecentItem struct {
	ID            int64     `json:"id"`
	Kind          string    `json:"kind"`
	Title         string    `json:"title"`
	Summary       string    `json:"summary"`
	OriginalTitle string    `json:"original_title"`
	PrimaryURL    string    `json:"primary_url"`
	PrimaryHost   string    `json:"primary_host"`
	SourceCount   int       `json:"source_count"`
	SocialScore   int       `json:"social_score"`
	Score         int       `json:"score"`
	FirstSeenAt   time.Time `json:"first_seen_at"`
}

// ArchNoteText is the title and Markdown of a digest or a note.
type ArchNoteText struct {
	Title    string `json:"title"`
	Markdown string `json:"markdown"`
}

// ArchPatternNote is one pattern note under its topic key.
type ArchPatternNote struct {
	Key string `json:"key"`
	ArchNoteText
}

// ArchNotesInput is one week's writing of the reader machine.
type ArchNotesInput struct {
	// Week is the ISO week, as 2026-W49.
	Week   string            `json:"week"`
	Digest ArchNoteText      `json:"digest"`
	Notes  []ArchPatternNote `json:"notes"`
}

// ArchNoteSaved says what became of one digest or note.
type ArchNoteSaved struct {
	Key string `json:"key"`
	// DocumentID is "" when it was skipped before a document was chosen.
	DocumentID string `json:"document_id,omitempty"`
	// Action is created, updated, unchanged or skipped.
	Action string `json:"action"`
	// Reason says why it was skipped: secret, trashed, hidden_from_ai,
	// shared or not_editable.
	Reason string `json:"reason,omitempty"`
}

// ArchNotesSaved is what SaveArchNotes did.
type ArchNotesSaved struct {
	CollectionID string          `json:"collection_id"`
	Digest       ArchNoteSaved   `json:"digest"`
	Notes        []ArchNoteSaved `json:"notes"`
}

// ArchDigestView is the latest digest as the web shows it.
type ArchDigestView struct {
	DocumentID string    `json:"document_id"`
	Title      string    `json:"title"`
	Week       string    `json:"week"`
	UpdatedAt  time.Time `json:"updated_at"`
	// Excerpt is plain text of at most 400 characters.
	Excerpt string `json:"excerpt"`
}

// ArchNoteView is a pattern note as the web lists it.
type ArchNoteView struct {
	DocumentID string    `json:"document_id"`
	Title      string    `json:"title"`
	UpdatedAt  time.Time `json:"updated_at"`
}

// ArchNotesView is the latest digest (nil before the first) and the
// pattern notes, the latest changed first; documents in the trash are left out.
type ArchNotesView struct {
	Digest *ArchDigestView `json:"digest"`
	Notes  []ArchNoteView  `json:"notes"`
}

func (t *ArchNoteText) check(what string) error {
	var err error
	if t.Title, err = checkTitle(t.Title); err != nil {
		return fmt.Errorf("%s: %w", what, err)
	}
	if t.Title == "" {
		return invalid("%s: title must not be empty", what)
	}
	t.Markdown = strings.TrimSpace(t.Markdown)
	if !utf8.ValidString(t.Markdown) {
		return invalid("%s: markdown must be valid UTF-8", what)
	}
	if n := utf8.RuneCountInString(t.Markdown); n < 1 || n > ArchNoteBodyMax {
		return invalid("%s: markdown must be 1 to %d characters", what, ArchNoteBodyMax)
	}
	return nil
}

func (in *ArchNotesInput) check() error {
	if !archWeekPattern.MatchString(in.Week) {
		return invalid("week must be an ISO week such as 2026-W49")
	}
	if err := in.Digest.check("digest"); err != nil {
		return err
	}
	if len(in.Notes) > ArchNotesMax {
		return invalid("at most %d notes", ArchNotesMax)
	}
	seen := map[string]bool{}
	for i := range in.Notes {
		n := &in.Notes[i]
		if len(n.Key) > ArchNoteKeyMax || !archNoteKeyPattern.MatchString(n.Key) {
			return invalid("note %d: key must be kebab-case of lower-case letters and digits, at most %d characters", i+1, ArchNoteKeyMax)
		}
		if seen[n.Key] {
			return invalid("note %d: key %s is sent twice", i+1, n.Key)
		}
		seen[n.Key] = true
		if err := n.check(fmt.Sprintf("note %d", i+1)); err != nil {
			return err
		}
	}
	return nil
}

// ArchItemsRecent lists up to limit items of v kept (handed over) since
// since, the best scored and most posted first, for the reader machineID;
// ErrArchNotReader for any other machine. An item whose texts no longer open
// is left out.
func (s *Service) ArchItemsRecent(ctx context.Context, v Viewer, machineID int64, since time.Time, limit int) ([]ArchRecentItem, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	if s.arch == nil {
		return nil, errArchNoKey
	}
	if machineID <= 0 {
		return nil, invalid("machine id must be a positive integer")
	}
	if limit <= 0 || limit > ArchRecentMax {
		return nil, invalid("limit must be 1 to %d", ArchRecentMax)
	}
	if since.IsZero() {
		return nil, invalid("since must be a time")
	}
	out := []ArchRecentItem{}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var reader bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.arch_settings r WHERE `+archReaderCondition+`)`,
			sc.viewer, machineID, s.tenantID).Scan(&reader); err != nil {
			return fmt.Errorf("kb: architecture reader: %w", err)
		}
		if !reader {
			return ErrArchNotReader
		}
		rows, err := tx.Query(ctx, `SELECT `+archItemColumns+` FROM kb.arch_items WHERE owner_id = $1 AND created_at >= $2
			ORDER BY score DESC, source_count DESC, id DESC LIMIT $3`, sc.viewer, since, limit)
		if err != nil {
			return fmt.Errorf("kb: recent architecture news: %w", err)
		}
		items, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (ArchItem, error) { return s.scanArchItem(sc.viewer, r) })
		if err != nil {
			return fmt.Errorf("kb: recent architecture news: %w", err)
		}
		for _, it := range items {
			if it.Unreadable {
				continue
			}
			out = append(out, ArchRecentItem{ID: it.ID, Kind: it.Kind, Title: it.Title, Summary: it.Summary, OriginalTitle: it.OriginalTitle,
				PrimaryURL: it.PrimaryURL, PrimaryHost: it.PrimaryHost, SourceCount: it.SourceCount, SocialScore: it.SocialScore,
				Score: it.Score, FirstSeenAt: it.FirstSeenAt})
		}
		return nil
	})
	return out, err
}

// SaveArchNotes keeps the week's digest and pattern notes the reader
// machineID of v wrote, as AI-made private notes of v (see the top of this
// file). The whole input is checked before anything is written; opID makes
// the call run once.
func (s *Service) SaveArchNotes(ctx context.Context, v Viewer, machineID int64, in ArchNotesInput, opID string) (ArchNotesSaved, error) {
	if v.guest() {
		return ArchNotesSaved{}, ErrForbidden
	}
	if err := in.check(); err != nil {
		return ArchNotesSaved{}, err
	}
	type req struct {
		MachineID int64
		Notes     ArchNotesInput
	}
	return archMachineWrite(ctx, s, v, machineID, opID, "arch_notes_save", req{machineID, in}, func(tx pgx.Tx) (ArchNotesSaved, error) {
		collection, err := s.archNotesCollection(ctx, tx, v)
		if err != nil {
			return ArchNotesSaved{}, err
		}
		hidden, err := hiddenChain(ctx, tx, collection)
		if err != nil {
			return ArchNotesSaved{}, err
		}
		out := ArchNotesSaved{CollectionID: collection, Notes: make([]ArchNoteSaved, 0, len(in.Notes))}
		if out.Digest, err = s.saveArchNote(ctx, tx, v, collection, hidden, archNoteDigest, in.Week, in.Digest, ArchDigestTag); err != nil {
			return ArchNotesSaved{}, err
		}
		for _, n := range in.Notes {
			saved, err := s.saveArchNote(ctx, tx, v, collection, hidden, archNotePattern, n.Key, n.ArchNoteText, ArchPatternTag)
			if err != nil {
				return ArchNotesSaved{}, err
			}
			out.Notes = append(out.Notes, saved)
		}
		return out, nil
	})
}

// archNotesCollection is the collection new digests and notes of v go into,
// made (and remembered in v's architecture settings, which the reader check
// found) when v has none yet or deleted it.
func (s *Service) archNotesCollection(ctx context.Context, tx pgx.Tx, v Viewer) (string, error) {
	var id *string
	if err := tx.QueryRow(ctx, `SELECT notes_collection_id::text FROM kb.arch_settings WHERE owner_id = $1`, v.UserID).Scan(&id); err != nil {
		return "", fmt.Errorf("kb: architecture notes collection: %w", err)
	}
	if id != nil {
		return *id, nil
	}
	made := newUUID()
	if _, err := tx.Exec(ctx, `INSERT INTO kb.collections (id, tenant_id, owner_id, name, sort_order, created_at, updated_at)
		VALUES ($1, $2, $3, $4, 0, $5, $5)`, made, s.tenantID, v.UserID, ArchNotesCollectionName, s.now()); err != nil {
		return "", fmt.Errorf("kb: architecture notes collection: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE kb.arch_settings SET notes_collection_id = $2 WHERE owner_id = $1`, v.UserID, made); err != nil {
		return "", fmt.Errorf("kb: architecture notes collection: %w", err)
	}
	return made, nil
}

// saveArchNote writes one digest or note of v: a new version of the
// document kept for kind and key, or a new document tagged tag in
// collection (hidden: the collection is hidden from AI, so none is made).
func (s *Service) saveArchNote(ctx context.Context, tx pgx.Tx, v Viewer, collection string, hidden bool, kind, key string, text ArchNoteText, tag string) (ArchNoteSaved, error) {
	out := ArchNoteSaved{Key: key}
	skip := func(reason string) (ArchNoteSaved, error) {
		out.Action, out.Reason = archNoteSkipped, reason
		return out, nil
	}
	// What strangers wrote, rewritten by AI: a secret in it is never kept.
	if refuseSecrets(text.Title, text.Markdown) != nil {
		return skip("secret")
	}
	var docID string
	err := tx.QueryRow(ctx, `SELECT document_id::text FROM kb.arch_notes WHERE owner_id = $1 AND kind = $2 AND note_key = $3`,
		v.UserID, kind, key).Scan(&docID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return out, fmt.Errorf("kb: architecture notes: %w", err)
	}
	now := s.now()
	if err == nil {
		out.DocumentID = docID
		d, err := s.ownDocument(ctx, tx, v, docID, notTrashed)
		if errors.Is(err, ErrNotFound) {
			// The row is there, so the document is: in the owner's trash.
			return skip("trashed")
		}
		if err != nil {
			return out, err
		}
		if err := s.aiEditable(ctx, tx, d); err != nil {
			switch {
			case errors.Is(err, ErrNotFound):
				return skip("hidden_from_ai")
			case errors.Is(err, ErrShared):
				return skip("shared")
			case errors.Is(err, ErrInvalid):
				return skip("not_editable")
			}
			return out, err
		}
		if err := s.aiOutsideMemory(ctx, tx, d.ID); err != nil {
			if errors.Is(err, ErrMemoryRememberOnly) {
				return skip("not_editable")
			}
			return out, err
		}
		after, err := s.newVersion(ctx, tx, v, d, d.Version, text.Title, text.Markdown, viaAI, "", 0)
		if err != nil {
			return out, err
		}
		out.Action = archNoteUnchanged
		if after.Version > d.Version {
			out.Action = archNoteUpdated
			if _, err := tx.Exec(ctx, `UPDATE kb.arch_notes SET updated_at = $4 WHERE owner_id = $1 AND kind = $2 AND note_key = $3`,
				v.UserID, kind, key, now); err != nil {
				return out, fmt.Errorf("kb: architecture notes: %w", err)
			}
		}
		return out, nil
	}
	if hidden {
		return skip("hidden_from_ai")
	}
	d, err := s.insertDocument(ctx, tx, v, NewDocument{Title: text.Title, Markdown: text.Markdown, Kind: "note", Lang: "vi",
		Scope: ScopePersonal, CollectionID: collection}, viaAI)
	if err != nil {
		return out, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO kb.tags (document_id, tag) VALUES ($1, $2)`, d.ID, tag); err != nil {
		return out, fmt.Errorf("kb: architecture notes tags: %w", err)
	}
	if err := s.reindex(ctx, tx, d.ID); err != nil {
		return out, err
	}
	if err := s.aiWritten(ctx, tx, d.ID); err != nil {
		return out, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO kb.arch_notes (owner_id, kind, note_key, document_id, created_at, updated_at)
		VALUES ($1, $2, $3, $4, $5, $5)`, v.UserID, kind, key, d.ID, now); err != nil {
		return out, fmt.Errorf("kb: architecture notes: %w", err)
	}
	out.DocumentID, out.Action = d.ID, archNoteCreated
	return out, nil
}

// ArchNotes is v's latest weekly digest and pattern notes, for the web.
func (s *Service) ArchNotes(ctx context.Context, v Viewer) (ArchNotesView, error) {
	if v.guest() {
		return ArchNotesView{}, ErrForbidden
	}
	out := ArchNotesView{Notes: []ArchNoteView{}}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var dg ArchDigestView
		var markdown *string
		err := tx.QueryRow(ctx, `SELECT n.note_key, d.id::text, d.title, d.updated_at,
				(SELECT ver.markdown FROM kb.versions ver WHERE ver.document_id = d.id ORDER BY ver.version DESC LIMIT 1)
			FROM kb.arch_notes n JOIN kb.documents d ON d.id = n.document_id
			WHERE n.owner_id = $1 AND n.kind = 'digest' AND d.owner_id = $1 AND d.deleted_at IS NULL
			ORDER BY n.note_key DESC LIMIT 1`, sc.viewer).Scan(&dg.Week, &dg.DocumentID, &dg.Title, &dg.UpdatedAt, &markdown)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
		case err != nil:
			return fmt.Errorf("kb: architecture digest: %w", err)
		default:
			if markdown != nil {
				dg.Excerpt = archExcerpt(*markdown)
			}
			out.Digest = &dg
		}
		rows, err := tx.Query(ctx, `SELECT d.id::text, d.title, d.updated_at FROM kb.arch_notes n JOIN kb.documents d ON d.id = n.document_id
			WHERE n.owner_id = $1 AND n.kind = 'pattern' AND d.owner_id = $1 AND d.deleted_at IS NULL
			ORDER BY d.updated_at DESC, d.id LIMIT $2`, sc.viewer, archNotesListMax)
		if err != nil {
			return fmt.Errorf("kb: architecture notes: %w", err)
		}
		notes, err := pgx.CollectRows(rows, pgx.RowToStructByPos[ArchNoteView])
		if err != nil {
			return fmt.Errorf("kb: architecture notes: %w", err)
		}
		if notes != nil {
			out.Notes = notes
		}
		return nil
	})
	return out, err
}

// archExcerpt is the start of a digest's Markdown as plain text: quoted
// lines (the notice that it was written automatically) and heading, list
// and emphasis marks left out, whitespace folded, at most archExcerptMax
// characters.
func archExcerpt(markdown string) string {
	var parts []string
	for _, line := range strings.Split(strings.ReplaceAll(markdown, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, ">") || strings.HasPrefix(line, "```") {
			continue
		}
		line = strings.TrimLeft(line, "#-*+ ")
		line = strings.NewReplacer("**", "", "__", "", "`", "").Replace(line)
		if line != "" {
			parts = append(parts, line)
		}
	}
	return cutRunes(strings.Join(strings.Fields(strings.Join(parts, " ")), " "), archExcerptMax)
}

// archNoteRow is one row of kb.arch_notes in the export.
type archNoteRow struct {
	Kind       string    `json:"kind"`
	Key        string    `json:"key"`
	DocumentID string    `json:"document_id"`
	UpdatedAt  time.Time `json:"updated_at"`
}

// exportArchNotes lists which document is which week's digest or topic's
// note (the documents themselves are in the export with the others).
func exportArchNotes(ctx context.Context, tx pgx.Tx, owner int64) ([]archNoteRow, error) {
	rows, err := tx.Query(ctx, `SELECT kind, note_key, document_id::text, updated_at FROM kb.arch_notes WHERE owner_id = $1
		ORDER BY kind, note_key`, owner)
	if err != nil {
		return nil, fmt.Errorf("kb: export architecture notes: %w", err)
	}
	list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[archNoteRow])
	if err != nil {
		return nil, fmt.Errorf("kb: export architecture notes: %w", err)
	}
	if list == nil {
		list = []archNoteRow{}
	}
	return list, nil
}
