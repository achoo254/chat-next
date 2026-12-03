package kb

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// A takedown is how an operator stops a shared document reported for abuse
// (ADR 0035). The operator names it by the address outsiders were given,
// /d/<uuid> or /l/<token>, and sees only what they saw: a document not
// shared at that address is ErrNotFound, so no private document is ever
// reached this way. The document is made private, every link revoked, the
// change logged in the privacy log (EventUnpublish) and recorded in
// kb.takedowns. Its owner keeps it and may share it again.

// Takedown is what a takedown did.
type Takedown struct {
	DocumentID string `json:"document_id"`
	// OwnerID owns the document: who is told of the takedown.
	OwnerID int64 `json:"owner_id"`
	// Title is the title outsiders saw.
	Title        string `json:"title"`
	WasPublic    bool   `json:"was_public"`
	LinksRevoked int    `json:"links_revoked"`
}

// shareAddress finds /d/<uuid> or /l/<token> in a share address (a whole
// URL or its path).
var shareAddress = regexp.MustCompile(`/(d|l)/([A-Za-z0-9_-]{32,43})(?:[/?#]|$)`)

// TakeDown takes down the document shared at address for operator, giving
// reason (1 to 500 characters). The caller checks that operator is one.
func (s *Service) TakeDown(ctx context.Context, operator int64, address, reason string) (Takedown, error) {
	reason = strings.TrimSpace(reason)
	if n := utf8.RuneCountInString(reason); n < 1 || n > 500 {
		return Takedown{}, invalid("the reason must be 1 to 500 characters")
	}
	if operator <= 0 {
		return Takedown{}, ErrForbidden
	}
	m := shareAddress.FindStringSubmatch(address)
	if m == nil {
		return Takedown{}, invalid("give the shared address: /d/<id> or /l/<token>")
	}
	var where, arg string
	switch m[1] {
	case "d":
		id, ok := canonicalUUID(m[2])
		if !ok {
			return Takedown{}, ErrNotFound
		}
		// $3 (the time) is unused here but keeps one query shape.
		where, arg = `d.id = $2::uuid AND d.is_public AND $3::timestamptz IS NOT NULL`, id
	default:
		if !IsShareToken(m[2]) {
			return Takedown{}, ErrNotFound
		}
		where, arg = `EXISTS (SELECT 1 FROM kb.share_links l WHERE l.document_id = d.id AND l.token_hash = $2 AND `+liveLink+`)`,
			tokenHash(m[2])
	}
	var out Takedown
	err := s.writeLogged(ctx, OpContent, func(tx pgx.Tx, rec *recorder) error {
		now := s.now()
		err := tx.QueryRow(ctx, `SELECT d.id::text, d.owner_id, coalesce(v.title, d.title), d.is_public FROM kb.documents d
			LEFT JOIN LATERAL (SELECT x.title FROM kb.versions x WHERE x.document_id = d.id ORDER BY x.version DESC LIMIT 1) v ON true
			WHERE `+where+` AND `+liveOwner+` FOR UPDATE OF d`, s.tenantID, arg, now).Scan(&out.DocumentID, &out.OwnerID, &out.Title, &out.WasPublic)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("kb: take down: %w", err)
		}
		rec.record(Event{Kind: EventUnpublish, Doc: out.DocumentID, At: now.Unix()})
		if _, err := tx.Exec(ctx, `UPDATE kb.documents SET is_public = false, indexable = false, updated_at = $2 WHERE id = $1`,
			out.DocumentID, now); err != nil {
			return fmt.Errorf("kb: take down: %w", err)
		}
		tag, err := tx.Exec(ctx, `UPDATE kb.share_links SET revoked_at = $2 WHERE document_id = $1 AND revoked_at IS NULL`, out.DocumentID, now)
		if err != nil {
			return fmt.Errorf("kb: take down: %w", err)
		}
		out.LinksRevoked = int(tag.RowsAffected())
		if _, err := tx.Exec(ctx, `INSERT INTO kb.takedowns (id, tenant_id, document_id, operator_id, reason, was_public, links_revoked, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, newUUID(), s.tenantID, out.DocumentID, operator, reason, out.WasPublic,
			out.LinksRevoked, now); err != nil {
			return fmt.Errorf("kb: record takedown: %w", err)
		}
		return nil
	})
	return out, err
}
