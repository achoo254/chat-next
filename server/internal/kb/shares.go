package kb

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
)

// How a document is shared (ADR 0035, plan kb-into-chat Q1, Q3): its owner
// publishes it at /d/<uuid> (search engines list it only when indexable), or
// hands out one secret link /l/<token> that anyone holding it opens until it
// expires or is revoked. A secret link never makes /d/<uuid> open. Taking a
// document back (unpublishing, the trash, an account deletion) revokes every
// link: sharing again takes a new one.

// ShareExpiry is how long a new secret link lasts.
type ShareExpiry string

// The expiries a link may get, as in the previous knowledge base.
const (
	ShareNever ShareExpiry = "none"
	Share7Days ShareExpiry = "7d"
	Share30Day ShareExpiry = "30d"
)

var shareExpiryDays = map[ShareExpiry]int{ShareNever: 0, Share7Days: 7, Share30Day: 30}

// ShareLink is the live secret link of a document as its owner sees it:
// never the token, which is shown once, when the link is made.
type ShareLink struct {
	Last4     string     `json:"last4"`
	CreatedAt time.Time  `json:"created_at"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
}

// ShareState is how a document of its owner is shared now.
type ShareState struct {
	IsPublic  bool       `json:"is_public"`
	Indexable bool       `json:"indexable"`
	Link      *ShareLink `json:"link,omitempty"`
	// InMemory: the document is a topic of its owner's AI memory, which may
	// hold sensitive facts. Sharing it is allowed; the app warns first.
	InMemory bool `json:"in_memory"`
}

// newTokenBytes is the size of a new token: 256 bits, 43 base64url
// characters. The previous knowledge base made 32-character tokens (192
// bits); those open only when their hash was imported.
const newTokenBytes = 32

var tokenShape = regexp.MustCompile(`^(?:[A-Za-z0-9_-]{32}|[A-Za-z0-9_-]{43})$`)

// tokenHash is what kb.share_links keeps of a token: the hex SHA-256 of its
// text, as the previous knowledge base did.
func tokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// ShareStateOf returns how v's document id is shared.
func (s *Service) ShareStateOf(ctx context.Context, v Viewer, id string) (ShareState, error) {
	if v.guest() {
		return ShareState{}, ErrForbidden
	}
	var out ShareState
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		d, err := readableDocument(ctx, tx, sc, id)
		if err != nil {
			return err
		}
		if d.OwnerID != v.UserID {
			return ErrForbidden
		}
		out, err = s.shareState(ctx, tx, d)
		return err
	})
	return out, err
}

func (s *Service) shareState(ctx context.Context, tx pgx.Tx, d Document) (ShareState, error) {
	out := ShareState{IsPublic: d.IsPublic, Indexable: d.Indexable}
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.collections c
		WHERE c.id = $1::uuid AND c.purpose = '`+memoryPurpose+`')`, nullIfEmpty(d.CollectionID)).Scan(&out.InMemory); err != nil {
		return ShareState{}, fmt.Errorf("kb: memory collection: %w", err)
	}
	var l ShareLink
	err := tx.QueryRow(ctx, `SELECT last4, created_at, expires_at FROM kb.share_links
		WHERE document_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)`, d.ID, s.now()).
		Scan(&l.Last4, &l.CreatedAt, &l.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, nil
	}
	if err != nil {
		return ShareState{}, fmt.Errorf("kb: read share link: %w", err)
	}
	out.Link = &l
	return out, nil
}

// SetPublication publishes v's document (indexable: search engines may
// list it) or takes it back. Taking it back also revokes its secret link,
// and is logged (EventUnpublish): a restored copy does not publish it again.
// Keeping it public but no longer listed is logged too (EventNoIndex).
// A document in the trash is not published, nor a confidential one
// (ErrConfidential).
func (s *Service) SetPublication(ctx context.Context, v Viewer, id string, public, indexable bool, opID string) (ShareState, error) {
	if indexable && !public {
		return ShareState{}, invalid("only a public document can be listed by search engines")
	}
	req := struct {
		ID        string `json:"id"`
		Public    bool   `json:"public"`
		Indexable bool   `json:"indexable"`
	}{id, public, indexable}
	return writeOnceLogged(ctx, s, v, opID, "set_publication", req, func(tx pgx.Tx, rec *recorder) (ShareState, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return ShareState{}, err
		}
		if public {
			if err := refuseConfidential(d); err != nil {
				return ShareState{}, err
			}
		}
		now := s.now()
		switch {
		case !public:
			rec.record(Event{Kind: EventUnpublish, Doc: d.ID, At: now.Unix()})
			if err := revokeLinks(ctx, tx, d.ID, now); err != nil {
				return ShareState{}, err
			}
		case d.Indexable && !indexable:
			rec.record(Event{Kind: EventNoIndex, Doc: d.ID, At: now.Unix()})
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.documents SET is_public = $2, indexable = $3, updated_at = $4 WHERE id = $1`,
			d.ID, public, indexable, now); err != nil {
			return ShareState{}, fmt.Errorf("kb: set publication: %w", err)
		}
		d.IsPublic, d.Indexable = public, indexable
		return s.shareState(ctx, tx, d)
	})
}

// CreateShareLink makes the secret link of v's document, revoking the one
// it had (logged, EventRevokeLinks). The token is returned here only; the
// database keeps its hash. A confidential document gets none
// (ErrConfidential). There is no operation id: a stored result would
// keep the token, and a lost answer is fixed by making another link.
func (s *Service) CreateShareLink(ctx context.Context, v Viewer, id string, expiry ShareExpiry) (string, ShareState, error) {
	days, ok := shareExpiryDays[expiry]
	if !ok {
		return "", ShareState{}, invalid("expiry must be none, 7d or 30d")
	}
	raw := make([]byte, newTokenBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", ShareState{}, fmt.Errorf("kb: share token: %w", err)
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	var out ShareState
	err := s.writeLogged(ctx, OpContent, func(tx pgx.Tx, rec *recorder) error {
		if err := s.writer(ctx, tx, v); err != nil {
			return err
		}
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return err
		}
		if err := refuseConfidential(d); err != nil {
			return err
		}
		now := s.now()
		var live bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.share_links WHERE document_id = $1 AND revoked_at IS NULL)`,
			d.ID).Scan(&live); err != nil {
			return fmt.Errorf("kb: share links: %w", err)
		}
		if live {
			rec.record(Event{Kind: EventRevokeLinks, Doc: d.ID, At: now.Unix()})
			if err := revokeLinks(ctx, tx, d.ID, now); err != nil {
				return err
			}
		}
		var expires *time.Time
		if days > 0 {
			t := now.Add(time.Duration(days) * day)
			expires = &t
		}
		if _, err := tx.Exec(ctx, `INSERT INTO kb.share_links (id, document_id, token_hash, last4, created_by, expires_at, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7)`, newUUID(), d.ID, tokenHash(token), token[len(token)-4:], v.UserID, expires, now); err != nil {
			return fmt.Errorf("kb: create share link: %w", err)
		}
		out, err = s.shareState(ctx, tx, d)
		return err
	})
	if err != nil {
		return "", ShareState{}, err
	}
	return token, out, nil
}

// RevokeShareLink stops the secret link of v's document for good (logged,
// EventRevokeLinks). Without a live link it changes nothing.
func (s *Service) RevokeShareLink(ctx context.Context, v Viewer, id, opID string) (ShareState, error) {
	req := struct {
		ID string `json:"id"`
	}{id}
	return writeOnceLogged(ctx, s, v, opID, "revoke_share_link", req, func(tx pgx.Tx, rec *recorder) (ShareState, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return ShareState{}, err
		}
		now := s.now()
		rec.record(Event{Kind: EventRevokeLinks, Doc: d.ID, At: now.Unix()})
		if err := revokeLinks(ctx, tx, d.ID, now); err != nil {
			return ShareState{}, err
		}
		return s.shareState(ctx, tx, d)
	})
}

// nullIfEmpty is nil for an empty id (a document at the top level).
func nullIfEmpty(id string) any {
	if id == "" {
		return nil
	}
	return id
}

// revokeLinks stops every live link of document id at now.
func revokeLinks(ctx context.Context, tx pgx.Tx, id string, now time.Time) error {
	if _, err := tx.Exec(ctx, `UPDATE kb.share_links SET revoked_at = $2 WHERE document_id = $1 AND revoked_at IS NULL`, id, now); err != nil {
		return fmt.Errorf("kb: revoke share links: %w", err)
	}
	return nil
}
