package kb

import (
	"context"
	"fmt"
	"strings"

	"app.local/server/internal/vifold"
	"github.com/jackc/pgx/v5"
)

// Bounds of tag suggestions.
const (
	// suggestTagsMax is how many tags a suggestion holds at most.
	suggestTagsMax = 8
	// suggestTagsPool is how many of the viewer's most used tags are tried.
	suggestTagsPool = 200
)

// SuggestTags proposes, for v's own document id, tags v already uses on
// other documents whose every word is in this one (title, text or the text
// read from its file), the most used first (case aside). It runs only when the user asks,
// on the server and without AI: nothing of the document leaves it, and a tag
// the document already has is not proposed.
func (s *Service) SuggestTags(ctx context.Context, v Viewer, id string) ([]string, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	out := []string{}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		d, err := readableDocument(ctx, tx, sc, id)
		if err != nil {
			return err
		}
		if d.OwnerID != v.UserID {
			return ErrForbidden
		}
		has := map[string]bool{}
		for _, t := range d.Tags {
			has[strings.ToLower(t)] = true
		}
		rows, err := tx.Query(ctx, `SELECT min(t.tag) FROM kb.tags t JOIN kb.documents d ON d.id = t.document_id
			WHERE `+readable("d")+` AND d.owner_id = $2 AND t.document_id <> $4::uuid
			GROUP BY lower(t.tag) ORDER BY count(*) DESC, lower(t.tag) LIMIT $5`, sc.args(d.ID, suggestTagsPool)...)
		if err != nil {
			return fmt.Errorf("kb: suggest tags: %w", err)
		}
		var pool []string
		for rows.Next() {
			var tag string
			if err := rows.Scan(&tag); err != nil {
				rows.Close()
				return fmt.Errorf("kb: suggest tags: %w", err)
			}
			if !has[strings.ToLower(tag)] {
				pool = append(pool, tag)
			}
		}
		if err := rows.Err(); err != nil {
			return fmt.Errorf("kb: suggest tags: %w", err)
		}
		seen := map[string]bool{}
		for _, tag := range pool {
			tokens := vifold.Tokens(tag)
			if len(tokens) == 0 || seen[strings.ToLower(tag)] {
				continue
			}
			// Whole words only: the last word of a tag is no prefix.
			q := strings.TrimSuffix(tsAll(tokens), ":*")
			var held bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.search_parts p WHERE p.document_id = $1 AND p.tsv @@ $2::tsquery)`,
				d.ID, q).Scan(&held); err != nil {
				return fmt.Errorf("kb: suggest tags: %w", err)
			}
			if held {
				seen[strings.ToLower(tag)] = true
				out = append(out, tag)
				if len(out) == suggestTagsMax {
					break
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}
