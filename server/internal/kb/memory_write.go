package kb

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"app.local/server/internal/vifold"
	"github.com/jackc/pgx/v5"
)

// Errors of Remember, besides ErrClosed, ErrSecret, ErrNeverKept, ErrShared
// and ErrInvalid.
var (
	// ErrMemoryPaused: the user paused the memory; nothing is kept or read.
	ErrMemoryPaused = errors.New("kb: the user paused their memory; nothing is saved or read until they turn it back on")
	// ErrSensitiveOff: a sensitive fact while the user keeps sensitive
	// topics out of the memory.
	ErrSensitiveOff = errors.New("kb: the user keeps sensitive topics out of their memory")
	// ErrTopicUnavailable: the topic of that name cannot be written by AI
	// (hidden from AI, or not a note).
	ErrTopicUnavailable = errors.New("kb: this memory topic cannot be written now; use another topic")
)

// Bounds of a remembered fact.
const (
	MaxTopicChars = 120
	MaxFactChars  = 2000
	// MemoryUndoTTL is how long a memory write can be undone.
	MemoryUndoTTL = 24 * time.Hour
)

// memoryDay is the zone a fact is dated in (Vietnam, no daylight saving).
var memoryDay = time.FixedZone("ICT", 7*60*60)

// memoryCollectionNames name the memory collection by the language of the
// topic that makes it.
var memoryCollectionNames = map[string]string{"vi": "Trí nhớ", "en": "Memory"}

// RememberFact is one fact AI keeps about the user, under a topic: of every
// chat (ChatID 0) or of one chat. Sensitive is AI's own judgement that the
// fact is a sensitive topic (health, religion, politics and the like).
type RememberFact struct {
	Topic     string `json:"topic"`
	Fact      string `json:"fact"`
	ChatID    int64  `json:"chat_id"`
	Sensitive bool   `json:"sensitive"`
	// Lang is the language of a new topic, vi (default) or en.
	Lang string `json:"lang"`
	// MemoryScope is the repository and the machine the topic is of
	// (memory_scope.go); a fact of one chat has neither.
	MemoryScope
}

// Remembered is what Remember wrote: Action created (a new topic) or
// appended, and the token that undoes exactly this write once, until
// UndoExpiresAt (UndoMemory).
type Remembered struct {
	DocumentID string `json:"document_id"`
	Topic      string `json:"topic"`
	Action     string `json:"action"`
	// UndoToken is only in the first answer: the answer kept for a retry
	// (kb.operations) leaves it out, so the token is stored nowhere but as
	// its hash. A retry answers "" and the write is undone from the memory
	// page instead.
	UndoToken     string    `json:"-"`
	UndoExpiresAt time.Time `json:"undo_expires_at"`
}

func (in *RememberFact) check() error {
	in.Topic = strings.Join(strings.Fields(in.Topic), " ")
	in.Fact = strings.Join(strings.Fields(in.Fact), " ")
	if in.Topic == "" || !utf8.ValidString(in.Topic) || utf8.RuneCountInString(in.Topic) > MaxTopicChars {
		return invalid("topic must be one line of 1 to %d characters", MaxTopicChars)
	}
	if in.Fact == "" || !utf8.ValidString(in.Fact) || utf8.RuneCountInString(in.Fact) > MaxFactChars {
		return invalid("fact must be 1 to %d characters", MaxFactChars)
	}
	if in.ChatID < 0 {
		return invalid("chat id must be positive")
	}
	if err := in.MemoryScope.check(); err != nil {
		return err
	}
	if in.ChatID != 0 && !in.MemoryScope.broad() {
		return invalid("a fact of one chat has no repo or machine")
	}
	if in.Lang == "" {
		in.Lang = "vi"
	}
	if in.Lang != "vi" && in.Lang != "en" {
		return invalid("lang must be vi or en")
	}
	if err := refuseSecrets(in.Topic, in.Fact); err != nil {
		return err
	}
	if holdsNeverKeptNumber(in.Topic + " " + in.Fact) {
		return ErrNeverKept
	}
	return nil
}

// Remember adds one dated fact ("- yyyy-mm-dd: …") to v's memory topic of
// that name (folded: case and diacritics aside) and chat, made when new in
// v's memory collection. It writes like any content write (the switch,
// write()), at once and without a preview: the undo token it returns takes
// it back within 24 hours. A paused memory, a sensitive fact while those
// are off, a secret or a never-kept number is refused, and so is a topic AI
// may not read or one that is shared. Only topics AI may read are matched:
// one hidden from AI or withheld is as if missing, and a new topic is made
// beside it. The remembers of one user run one at a time, so two at once on
// one topic append both and make it once. A sensitive fact marks the topic
// it joins as sensitive.
//
// With an operation id the result is kept to answer a retry, without its
// undo token (Remembered.UndoToken).
func (s *Service) Remember(ctx context.Context, v Viewer, in RememberFact, opID string) (Remembered, error) {
	if err := in.check(); err != nil {
		return Remembered{}, err
	}
	return writeOnce(ctx, s, v, opID, "memory_remember", in, func(tx pgx.Tx) (Remembered, error) {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('kb:memory:' || $1::bigint, 0))`, v.UserID); err != nil {
			return Remembered{}, fmt.Errorf("kb: memory lock: %w", err)
		}
		settings, err := readMemorySettings(ctx, tx, v.UserID)
		if err != nil {
			return Remembered{}, err
		}
		if settings.Paused {
			return Remembered{}, ErrMemoryPaused
		}
		if in.Sensitive && !settings.Sensitive {
			return Remembered{}, ErrSensitiveOff
		}
		now := s.now()
		line := "- " + now.In(memoryDay).Format(time.DateOnly) + ": " + in.Fact
		topic, err := s.findTopic(ctx, tx, v, in.Topic, in.ChatID, in.MemoryScope)
		if err != nil {
			return Remembered{}, err
		}
		var out Remembered
		var previous *int
		var written int
		if topic != "" {
			d, err := s.ownDocument(ctx, tx, v, topic, notTrashed)
			if err != nil {
				return Remembered{}, err
			}
			if err := s.aiEditable(ctx, tx, d); err != nil {
				if errors.Is(err, ErrShared) {
					return Remembered{}, err
				}
				return Remembered{}, ErrTopicUnavailable
			}
			if in.Sensitive {
				if err := s.markSensitive(ctx, tx, d.ID); err != nil {
					return Remembered{}, err
				}
			}
			var current *string
			if err := tx.QueryRow(ctx, `SELECT markdown FROM kb.versions WHERE document_id = $1 AND version = $2`, d.ID, d.Version).Scan(&current); err != nil {
				return Remembered{}, fmt.Errorf("kb: read topic: %w", err)
			}
			body := line
			if current != nil {
				body = strings.TrimSpace(*current + "\n" + line)
			}
			if checkMarkdown(body) != nil {
				return Remembered{}, invalid("this topic is full; save the fact under a new topic")
			}
			after, err := s.newVersion(ctx, tx, v, d, d.Version, d.Title, body, viaAI, "", 0)
			if err != nil {
				return Remembered{}, err
			}
			prev := d.Version
			previous, written = &prev, after.Version
			out = Remembered{DocumentID: d.ID, Topic: d.Title, Action: "appended"}
		} else {
			d, err := s.newTopic(ctx, tx, v, in, line)
			if err != nil {
				return Remembered{}, err
			}
			// A memory collection hidden from AI, or a chat hidden from AI,
			// keeps the new topic from AI: it is not made.
			if err := s.aiTouchable(ctx, tx, d.ID); err != nil {
				if errors.Is(err, ErrNotFound) {
					return Remembered{}, ErrTopicUnavailable
				}
				return Remembered{}, err
			}
			written = d.Version
			out = Remembered{DocumentID: d.ID, Topic: d.Title, Action: "created"}
		}
		token, err := newUndoToken()
		if err != nil {
			return Remembered{}, err
		}
		out.UndoToken, out.UndoExpiresAt = token, now.Add(MemoryUndoTTL)
		if _, err := tx.Exec(ctx, `INSERT INTO kb.memory_undos (token_hash, user_id, document_id, action, previous_version, written_version, line, expires_at, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
			undoTokenHash(token), v.UserID, out.DocumentID, out.Action, previous, written, line, out.UndoExpiresAt, now); err != nil {
			return Remembered{}, fmt.Errorf("kb: memory undo: %w", err)
		}
		return out, nil
	})
}

// findTopic returns the id of v's live memory topic AI may read titled
// title (folded) of chatID (0: of every chat) and of scope, the latest
// changed when several; "" when there is none.
func (s *Service) findTopic(ctx context.Context, tx pgx.Tx, v Viewer, title string, chatID int64, scope MemoryScope) (string, error) {
	rows, err := tx.Query(ctx, `SELECT d.id::text, d.title, ARRAY(SELECT t.tag FROM kb.tags t WHERE t.document_id = d.id)
		FROM kb.documents d JOIN kb.collections c ON c.id = d.collection_id AND c.owner_id = $2 AND c.purpose = '`+memoryPurpose+`'
		WHERE d.tenant_id = $1 AND d.owner_id = $2 AND d.deleted_at IS NULL AND `+aiVisible("d")+`
		ORDER BY d.updated_at DESC, d.id`, s.tenantID, v.UserID)
	if err != nil {
		return "", fmt.Errorf("kb: memory topics: %w", err)
	}
	defer rows.Close()
	want := vifold.Fold(title)
	for rows.Next() {
		var id, name string
		var tags []string
		if err := rows.Scan(&id, &name, &tags); err != nil {
			return "", fmt.Errorf("kb: memory topics: %w", err)
		}
		if chatOfTags(tags) == chatID && scopeOfTags(tags) == scope && vifold.Fold(name) == want {
			return id, nil
		}
	}
	if err := rows.Err(); err != nil {
		return "", fmt.Errorf("kb: memory topics: %w", err)
	}
	return "", nil
}

// newTopic makes a memory topic of v holding line, in v's memory collection
// (made on first use), tagged with its chat and as sensitive.
func (s *Service) newTopic(ctx context.Context, tx pgx.Tx, v Viewer, in RememberFact, line string) (Document, error) {
	if _, err := tx.Exec(ctx, `INSERT INTO kb.collections (id, tenant_id, owner_id, name, sort_order, purpose, created_at, updated_at)
		VALUES ($1, $2, $3, $4, -1, '`+memoryPurpose+`', $5, $5)
		ON CONFLICT (owner_id, purpose) WHERE purpose IS NOT NULL DO NOTHING`,
		newUUID(), s.tenantID, v.UserID, memoryCollectionNames[in.Lang], s.now()); err != nil {
		return Document{}, fmt.Errorf("kb: memory collection: %w", err)
	}
	var collection string
	if err := tx.QueryRow(ctx, `SELECT id::text FROM kb.collections WHERE owner_id = $1 AND purpose = '`+memoryPurpose+`'`, v.UserID).Scan(&collection); err != nil {
		return Document{}, fmt.Errorf("kb: memory collection: %w", err)
	}
	d, err := s.insertDocument(ctx, tx, v, NewDocument{
		Title: in.Topic, Markdown: line, Kind: "note", Lang: in.Lang, Scope: ScopePersonal, CollectionID: collection,
	}, viaAI)
	if err != nil {
		return Document{}, err
	}
	var tags []string
	if in.ChatID != 0 {
		tags = append(tags, "chat:"+strconv.FormatInt(in.ChatID, 10))
	}
	tags = append(tags, in.MemoryScope.tags()...)
	if in.Sensitive {
		tags = append(tags, sensitiveTag)
	}
	if len(tags) == 0 {
		return d, nil
	}
	if _, err := tx.Exec(ctx, `INSERT INTO kb.tags (document_id, tag) SELECT $1, unnest($2::text[])`, d.ID, tags); err != nil {
		return Document{}, fmt.Errorf("kb: memory tags: %w", err)
	}
	if err := s.reindex(ctx, tx, d.ID); err != nil {
		return Document{}, err
	}
	return s.reload(ctx, tx, d.ID)
}

// markSensitive tags topic id (locked by the caller) as sensitive unless it
// is (case aside); the new version written next reindexes it.
func (s *Service) markSensitive(ctx context.Context, tx pgx.Tx, id string) error {
	var tagged bool
	var count int
	if err := tx.QueryRow(ctx, `SELECT bool_or(lower(tag) = $2) IS TRUE, count(*) FROM kb.tags WHERE document_id = $1`,
		id, sensitiveTag).Scan(&tagged, &count); err != nil {
		return fmt.Errorf("kb: memory tags: %w", err)
	}
	if tagged {
		return nil
	}
	if count >= MaxTags {
		return invalid("this topic has too many tags to be marked sensitive; save the fact under a new topic")
	}
	if _, err := tx.Exec(ctx, `INSERT INTO kb.tags (document_id, tag) VALUES ($1, $2) ON CONFLICT DO NOTHING`, id, sensitiveTag); err != nil {
		return fmt.Errorf("kb: memory tags: %w", err)
	}
	return nil
}

func newUndoToken() (string, error) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("kb: undo token: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}
