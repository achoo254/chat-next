package kb

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// The AI memory: one private document per topic in the owner's collection of
// purpose 'memory', each fact a dated line "- yyyy-mm-dd: …". A topic tagged
// chat:<id> belongs to that chat only; one tagged sensitive is a topic AI
// judged sensitive. Each memory write leaves an undo token (kb.memory_undos,
// its SHA-256 only) that takes exactly that write back, once, for 24 hours.

// Errors of an undo, besides ErrNotFound (no such token of the viewer, or
// its topic is gone).
var (
	// ErrUndoExpired: the token is older than 24 hours.
	ErrUndoExpired = errors.New("kb: the memory undo expired")
	// ErrUndoUsed: the token was already used.
	ErrUndoUsed = errors.New("kb: the memory undo was already used")
	// ErrUndoStale: the topic no longer holds the fact as written (its
	// owner edited it since).
	ErrUndoStale = errors.New("kb: the remembered fact is no longer in the topic")
)

const (
	memoryPurpose   = "memory"
	sensitiveTag    = "sensitive"
	memorySummaries = 160
	maxUndoToken    = 256
)

var (
	chatTagPattern = regexp.MustCompile(`^chat:([1-9][0-9]{0,17})$`)
	factLine       = regexp.MustCompile(`^\s*[-*]\s+\S`)
)

// MemorySettings are how AI uses one user's memory.
type MemorySettings struct {
	// Paused: AI neither writes nor reads the memory.
	Paused bool `json:"paused"`
	// Sensitive: AI may keep and read topics it judged sensitive.
	Sensitive bool `json:"sensitive"`
}

// MemoryTopic is one topic of the memory.
type MemoryTopic struct {
	Document
	// Summary is the newest two facts on one line.
	Summary string `json:"summary"`
	// ChatID is the chat the topic belongs to; 0 for every chat.
	ChatID    int64 `json:"chat_id,omitempty"`
	Sensitive bool  `json:"sensitive"`
	// MemoryScope is the repository and machine the topic is of.
	MemoryScope
	// Items counts the facts (list lines) of the topic.
	Items int `json:"items"`
}

// Memory is the memory of one user with its settings.
type Memory struct {
	MemorySettings
	Topics []MemoryTopic `json:"topics"`
}

// MemorySettingsChange changes the fields that are set.
type MemorySettingsChange struct {
	Paused    *bool `json:"paused,omitempty"`
	Sensitive *bool `json:"sensitive,omitempty"`
}

// UndoResult says what an undo did: Trashed when the write had made the
// topic (it went to the trash), otherwise the fact came out of the topic.
type UndoResult struct {
	DocumentID string `json:"document_id"`
	Trashed    bool   `json:"trashed"`
}

// chatOfTags is the chat a topic belongs to by its tags; 0 for none.
func chatOfTags(tags []string) int64 {
	for _, t := range tags {
		if m := chatTagPattern.FindStringSubmatch(t); m != nil {
			if id, err := strconv.ParseInt(m[1], 10, 64); err == nil {
				return id
			}
		}
	}
	return 0
}

// memoryFacts are the fact lines of a topic's text, without their marker.
func memoryFacts(markdown string) []string {
	var out []string
	for line := range strings.SplitSeq(markdown, "\n") {
		if factLine.MatchString(line) {
			out = append(out, strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(line), "-*")))
		}
	}
	return out
}

// memorySummary is the newest two facts on one line, cut to
// memorySummaries characters.
func memorySummary(facts []string) string {
	text := strings.Join(facts[max(0, len(facts)-2):], " · ")
	if utf8.RuneCountInString(text) <= memorySummaries {
		return text
	}
	return string([]rune(text)[:memorySummaries-1]) + "…"
}

func readMemorySettings(ctx context.Context, q rowQuerier, userID int64) (MemorySettings, error) {
	var ms MemorySettings
	err := q.QueryRow(ctx, `SELECT paused, sensitive FROM kb.memory_settings WHERE user_id = $1`, userID).Scan(&ms.Paused, &ms.Sensitive)
	if errors.Is(err, pgx.ErrNoRows) {
		return MemorySettings{}, nil
	}
	if err != nil {
		return MemorySettings{}, fmt.Errorf("kb: memory settings: %w", err)
	}
	return ms, nil
}

// GetMemory returns v's memory topics (outside the trash, newest change
// first) and settings.
func (s *Service) GetMemory(ctx context.Context, v Viewer) (Memory, error) {
	if v.guest() {
		return Memory{}, ErrForbidden
	}
	out := Memory{Topics: []MemoryTopic{}}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var err error
		if out.MemorySettings, err = readMemorySettings(ctx, tx, sc.viewer); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT `+documentColumns+`, COALESCE(lv.markdown, '') FROM kb.documents d
			JOIN kb.collections c ON c.id = d.collection_id AND c.owner_id = $2 AND c.purpose = '`+memoryPurpose+`'
			LEFT JOIN kb.versions lv ON lv.document_id = d.id
				AND lv.version = (SELECT max(v.version) FROM kb.versions v WHERE v.document_id = d.id)
			WHERE `+readable("d")+` AND d.owner_id = $2
			ORDER BY d.updated_at DESC, d.id`, sc.args()...)
		if err != nil {
			return fmt.Errorf("kb: memory: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var markdown string
			d, err := scanDocument(rowWithExtra{rows, &markdown})
			if err != nil {
				return fmt.Errorf("kb: memory: %w", err)
			}
			facts := memoryFacts(markdown)
			out.Topics = append(out.Topics, MemoryTopic{
				Document: d, Summary: memorySummary(facts), ChatID: chatOfTags(d.Tags),
				Sensitive: containsFold(d.Tags, sensitiveTag), MemoryScope: scopeOfTags(d.Tags), Items: len(facts),
			})
		}
		return rows.Err()
	})
	return out, err
}

// rowWithExtra scans the columns of scanDocument followed by extra.
type rowWithExtra struct {
	row   pgx.Row
	extra any
}

func (r rowWithExtra) Scan(dest ...any) error { return r.row.Scan(append(dest, r.extra)...) }

func containsFold(list []string, want string) bool {
	for _, s := range list {
		if strings.EqualFold(s, want) {
			return true
		}
	}
	return false
}

// SetMemorySettings changes v's memory settings. Pausing the memory and
// turning sensitive topics off take something away from AI and are logged
// (EventMemoryPause, EventMemorySensitiveOff); the other ways give back.
func (s *Service) SetMemorySettings(ctx context.Context, v Viewer, ch MemorySettingsChange, opID string) (MemorySettings, error) {
	return writeOnceLogged(ctx, s, v, opID, "memory_settings", ch, func(tx pgx.Tx, rec *recorder) (MemorySettings, error) {
		before, err := readMemorySettings(ctx, tx, v.UserID)
		if err != nil {
			return MemorySettings{}, err
		}
		after := before
		if ch.Paused != nil {
			after.Paused = *ch.Paused
		}
		if ch.Sensitive != nil {
			after.Sensitive = *ch.Sensitive
		}
		if after == before {
			return after, nil
		}
		at := s.now()
		if after.Paused && !before.Paused {
			rec.record(Event{Kind: EventMemoryPause, User: v.UserID, At: at.Unix()})
		}
		if !after.Sensitive && before.Sensitive {
			rec.record(Event{Kind: EventMemorySensitiveOff, User: v.UserID, At: at.Unix()})
		}
		if _, err := tx.Exec(ctx, `INSERT INTO kb.memory_settings (user_id, paused, sensitive, updated_at) VALUES ($1, $2, $3, $4)
			ON CONFLICT (user_id) DO UPDATE SET paused = $2, sensitive = $3, updated_at = $4`,
			v.UserID, after.Paused, after.Sensitive, at); err != nil {
			return MemorySettings{}, fmt.Errorf("kb: memory settings: %w", err)
		}
		return after, nil
	})
}

func undoTokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// withoutFact is markdown without the last line equal to line; false when
// no line is.
func withoutFact(markdown, line string) (string, bool) {
	lines := strings.Split(markdown, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if strings.TrimRight(lines[i], " \t\r") == line {
			return strings.TrimSpace(strings.Join(append(lines[:i:i], lines[i+1:]...), "\n")), true
		}
	}
	return "", false
}

// UndoMemory takes back the memory write of token, for the user who made it
// only, within its 24 hours and once. The token of a memory review's batch
// takes the whole batch back (undoReview). A write that made its topic sends the
// topic to the trash when nothing else was written to it since; otherwise
// the written fact comes out of the topic (the version before when the
// topic is as the write left it). Either way it takes something away from
// what AI reads, so it is logged: the trash as EventTrash, the fact taken
// out as EventMemoryUndo.
func (s *Service) UndoMemory(ctx context.Context, v Viewer, token, opID string) (UndoResult, error) {
	token = strings.TrimSpace(token)
	if token == "" || len(token) > maxUndoToken {
		return UndoResult{}, ErrNotFound
	}
	req := struct {
		Token string `json:"token"`
	}{undoTokenHash(token)}
	return writeOnceLogged(ctx, s, v, opID, "memory_undo", req, func(tx pgx.Tx, rec *recorder) (UndoResult, error) {
		var docID, action, line string
		var previous *int
		var written int
		var expires time.Time
		var used *time.Time
		err := tx.QueryRow(ctx, `SELECT document_id::text, action, previous_version, written_version, line, expires_at, used_at
			FROM kb.memory_undos WHERE token_hash = $1 AND user_id = $2 AND batch_hash IS NULL FOR UPDATE`, req.Token, v.UserID).
			Scan(&docID, &action, &previous, &written, &line, &expires, &used)
		if errors.Is(err, pgx.ErrNoRows) {
			// Not one remember's token (a batch's rows never answer this
			// lookup, whatever token names them): maybe a memory review's batch.
			res, found, err := s.undoReview(ctx, tx, v, req.Token)
			if err == nil && !found {
				err = ErrNotFound
			}
			return res, err
		}
		if err != nil {
			return UndoResult{}, fmt.Errorf("kb: memory undo: %w", err)
		}
		now := s.now()
		switch {
		case used != nil:
			return UndoResult{}, ErrUndoUsed
		case !now.Before(expires):
			return UndoResult{}, ErrUndoExpired
		}
		d, err := s.ownDocument(ctx, tx, v, docID, notTrashed)
		if err != nil {
			return UndoResult{}, err
		}
		untouched := d.Version == written
		var rest string
		if !untouched {
			var current *string
			if err := tx.QueryRow(ctx, `SELECT markdown FROM kb.versions WHERE document_id = $1 AND version = $2`, d.ID, d.Version).Scan(&current); err != nil {
				return UndoResult{}, fmt.Errorf("kb: memory undo: %w", err)
			}
			var found bool
			if current != nil {
				rest, found = withoutFact(*current, line)
			}
			if !found {
				return UndoResult{}, ErrUndoStale
			}
		}
		res := UndoResult{DocumentID: d.ID}
		switch {
		case action == "created" && (untouched || rest == ""):
			if err := s.moveToTrash(ctx, tx, rec, []string{d.ID}); err != nil {
				return UndoResult{}, err
			}
			res.Trashed = true
		default:
			var after Document
			if untouched && previous != nil {
				var markdown *string
				var title string
				if err := tx.QueryRow(ctx, `SELECT markdown, title FROM kb.versions WHERE document_id = $1 AND version = $2`, d.ID, *previous).
					Scan(&markdown, &title); err != nil {
					return UndoResult{}, fmt.Errorf("kb: memory undo: %w", err)
				}
				if markdown == nil {
					return UndoResult{}, ErrUndoStale
				}
				if title == "" {
					title = d.Title
				}
				after, err = s.newVersion(ctx, tx, v, d, d.Version, title, *markdown, "restore", "", *previous)
			} else {
				after, err = s.newVersion(ctx, tx, v, d, d.Version, d.Title, rest, "editor", "", 0)
			}
			if err != nil {
				return UndoResult{}, err
			}
			rec.record(Event{Kind: EventMemoryUndo, Doc: d.ID, Version: after.Version, At: now.Unix()})
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.memory_undos SET used_at = $2 WHERE token_hash = $1`, req.Token, now); err != nil {
			return UndoResult{}, fmt.Errorf("kb: memory undo: %w", err)
		}
		return res, nil
	})
}

// ForgetMemory moves every memory topic of v to the trash, each logged as
// EventTrash; how many.
func (s *Service) ForgetMemory(ctx context.Context, v Viewer, opID string) (int, error) {
	return writeOnceLogged(ctx, s, v, opID, "memory_forget", struct{}{}, func(tx pgx.Tx, rec *recorder) (int, error) {
		rows, err := tx.Query(ctx, `SELECT d.id::text FROM kb.documents d
			JOIN kb.collections c ON c.id = d.collection_id AND c.owner_id = $2 AND c.purpose = '`+memoryPurpose+`'
			WHERE d.tenant_id = $1 AND d.owner_id = $2 AND d.deleted_at IS NULL ORDER BY d.id FOR UPDATE OF d`, s.tenantID, v.UserID)
		if err != nil {
			return 0, fmt.Errorf("kb: forget memory: %w", err)
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return 0, fmt.Errorf("kb: forget memory: %w", err)
		}
		if len(ids) == 0 {
			return 0, nil
		}
		if err := s.moveToTrash(ctx, tx, rec, ids); err != nil {
			return 0, err
		}
		return len(ids), nil
	})
}
