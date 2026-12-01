package kb

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"app.local/server/internal/vifold"
	"github.com/jackc/pgx/v5"
)

// Bounds of the [[ ]] links resolved per save.
const (
	maxLinkTitles    = 100
	linkCandidates   = 20
	maxLinkTitleRune = MaxTitleChars
)

var (
	wikilinkPattern = regexp.MustCompile(`\[\[([^\]\n|]+)(?:\|[^\]\n]*)?\]\]`)
	fencePattern    = regexp.MustCompile("^\\s*(`{3,}|~{3,})")
)

// linkedTitles returns the distinct titles named by [[Title]] or
// [[Title|label]] outside fenced code, in order.
func linkedTitles(markdown string) []string {
	var titles []string
	seen := map[string]bool{}
	inFence := false
	for line := range strings.SplitSeq(markdown, "\n") {
		if fencePattern.MatchString(line) {
			inFence = !inFence
		}
		if inFence {
			continue
		}
		for _, m := range wikilinkPattern.FindAllStringSubmatch(line, -1) {
			t := strings.TrimSpace(m[1])
			if t == "" || seen[t] || len([]rune(t)) > maxLinkTitleRune {
				continue
			}
			seen[t] = true
			titles = append(titles, t)
		}
	}
	if len(titles) > maxLinkTitles {
		titles = titles[:maxLinkTitles]
	}
	return titles
}

type linkCandidate struct {
	id, title, lang string
	own             bool
}

// bestTarget picks the candidate title names: the same title (case and
// diacritics aside) first, else one holding the words whole; then the
// owner's own, the same language and the shortest title.
func bestTarget(title string, candidates []linkCandidate, lang string) (string, bool) {
	want := vifold.Fold(strings.TrimSpace(title))
	if want == "" {
		return "", false
	}
	word := regexp.MustCompile(`(^|[^\p{L}\p{N}])` + regexp.QuoteMeta(want) + `($|[^\p{L}\p{N}])`)
	type match struct {
		c     linkCandidate
		exact bool
	}
	var matches []match
	for _, c := range candidates {
		fold := vifold.Fold(c.title)
		if fold == want || word.MatchString(fold) {
			matches = append(matches, match{c, fold == want})
		}
	}
	if len(matches) == 0 {
		return "", false
	}
	rank := func(b bool) int {
		if b {
			return 0
		}
		return 1
	}
	slices.SortStableFunc(matches, func(a, b match) int {
		if d := rank(a.exact) - rank(b.exact); d != 0 {
			return d
		}
		if d := rank(a.c.own) - rank(b.c.own); d != 0 {
			return d
		}
		if d := rank(a.c.lang == lang) - rank(b.c.lang == lang); d != 0 {
			return d
		}
		return len([]rune(a.c.title)) - len([]rune(b.c.title))
	})
	return matches[0].c.id, true
}

func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// rebuildLinks replaces the [[ ]] links of document docID from its Markdown.
// A title resolves only among the documents its owner may read, so a link
// never reaches what the owner cannot open. Candidates are found by the
// Vietnamese fold of their title (chat_fold_name), then ranked by bestTarget.
func (s *Service) rebuildLinks(ctx context.Context, tx pgx.Tx, docID string, owner int64, lang, markdown string) error {
	if _, err := tx.Exec(ctx, `DELETE FROM kb.links WHERE source_id = $1 AND kind = 'wikilink'`, docID); err != nil {
		return fmt.Errorf("kb: links: %w", err)
	}
	sc := scope{tenantID: s.tenantID, viewer: owner, others: true}
	for _, title := range linkedTitles(markdown) {
		var target *string
		if id, ok := canonicalUUID(title); ok {
			var found bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.documents d WHERE d.id = $4 AND d.id <> $5 AND `+readable("d")+`)`,
				sc.args(id, docID)...).Scan(&found); err != nil {
				return fmt.Errorf("kb: links: %w", err)
			}
			if found {
				target = &id
			}
		} else {
			rows, err := tx.Query(ctx, `SELECT d.id::text, d.title, d.lang, d.owner_id = $2 FROM kb.documents d
				WHERE `+readable("d")+` AND d.id <> $4 AND public.chat_fold_name(d.title) LIKE '%' || $5 || '%'
				ORDER BY d.created_at, d.id LIMIT $6`, sc.args(docID, escapeLike(vifold.Fold(title)), linkCandidates)...)
			if err != nil {
				return fmt.Errorf("kb: links: %w", err)
			}
			var candidates []linkCandidate
			for rows.Next() {
				var c linkCandidate
				if err := rows.Scan(&c.id, &c.title, &c.lang, &c.own); err != nil {
					rows.Close()
					return fmt.Errorf("kb: links: %w", err)
				}
				candidates = append(candidates, c)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return fmt.Errorf("kb: links: %w", err)
			}
			if id, ok := bestTarget(title, candidates, lang); ok {
				target = &id
			}
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO kb.links (id, source_id, target_id, target_title, kind, created_at)
			VALUES ($1, $2, $3, $4, 'wikilink', $5) ON CONFLICT DO NOTHING`,
			newUUID(), docID, target, title, s.now()); err != nil {
			return fmt.Errorf("kb: links: %w", err)
		}
	}
	return nil
}

// LinkRef is one end of a link as the viewer may see it. DocumentID is
// empty when the viewer may not read the document; Title is then the title
// as written in the linking text, never the document's own. Written is, for
// an outgoing link, the text between [[ and ]] as the document writes it,
// so a client matches each [[ ]] by what it says rather than by the title
// of its target; it is empty on a backlink.
type LinkRef struct {
	DocumentID string `json:"document_id,omitempty"`
	Title      string `json:"title"`
	Written    string `json:"written,omitempty"`
}

// Links are the [[ ]] links of a document: those it writes (Outgoing) and
// the readable documents that link to it (Backlinks).
type Links struct {
	Outgoing  []LinkRef `json:"outgoing"`
	Backlinks []LinkRef `json:"backlinks"`
}

// DocumentLinks returns the links of a document v may read, filtered by
// what v may read.
func (s *Service) DocumentLinks(ctx context.Context, v Viewer, id string) (Links, error) {
	out := Links{Outgoing: []LinkRef{}, Backlinks: []LinkRef{}}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		d, err := readableDocument(ctx, tx, sc, id)
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `
			SELECT COALESCE(d.id::text, ''), COALESCE(d.title, l.target_title), l.target_title
			FROM kb.links l
			LEFT JOIN kb.documents d ON d.id = l.target_id AND `+readable("d")+`
			WHERE l.source_id = $4 AND (d.id IS NOT NULL OR l.target_title <> '')
			ORDER BY l.created_at, l.id`, sc.args(d.ID)...)
		if err != nil {
			return fmt.Errorf("kb: links: %w", err)
		}
		if out.Outgoing, err = scanLinkRefs(rows, true); err != nil {
			return err
		}
		rows, err = tx.Query(ctx, `
			SELECT d.id::text, d.title FROM kb.documents d
			WHERE `+readable("d")+` AND d.id <> $4
				AND EXISTS (SELECT 1 FROM kb.links l WHERE l.source_id = d.id AND l.target_id = $4)
			ORDER BY d.title, d.id`, sc.args(d.ID)...)
		if err != nil {
			return fmt.Errorf("kb: backlinks: %w", err)
		}
		out.Backlinks, err = scanLinkRefs(rows, false)
		return err
	})
	return out, err
}

// scanLinkRefs reads rows of (id, title) and, when written, the text as
// written.
func scanLinkRefs(rows pgx.Rows, written bool) ([]LinkRef, error) {
	defer rows.Close()
	out := []LinkRef{}
	for rows.Next() {
		var r LinkRef
		dest := []any{&r.DocumentID, &r.Title}
		if written {
			dest = append(dest, &r.Written)
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, fmt.Errorf("kb: links: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: links: %w", err)
	}
	return out, nil
}
