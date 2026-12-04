package kb

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// Search by meaning (ADR 0035): the owner's tunelo machine asks Jev, with
// the owner's own key, which of the owner's documents answer a query. The
// machine reads what it sends through these three reads only, each right
// before its send; documents hidden from AI never reach them, and the
// hits are read again for the owner before the web shows them.

// Bounds of one search by meaning.
const (
	// MeaningCandidates is how many documents the first question weighs.
	MeaningCandidates = MaxAIDocuments
	// MeaningSummaryChars is the start of a document sent with its title.
	MeaningSummaryChars = 280
	// MeaningPassagesMax and MeaningPassagesPerDocument bound the second
	// question; a passage is cut to MeaningPassageChars.
	MeaningPassagesMax         = 24
	MeaningPassagesPerDocument = 8
	MeaningPassageChars        = 900
)

// MeaningCandidate is a document of the first question: its title and the
// start of its text.
type MeaningCandidate struct {
	ID      string
	Title   string
	Summary string
}

// MeaningPassage is a passage of the second question.
type MeaningPassage struct {
	DocumentID string
	Anchor     string
	Heading    string
	Text       string
}

// MeaningRef names a passage a machine found relevant, with how much
// (0 to 1).
type MeaningRef struct {
	DocumentID string
	Anchor     string
	Relevance  float64
}

// CandidatesForAI returns up to MeaningCandidates of v's documents in
// scope that AI may read, most recently changed first, with their title
// and the start of their latest text. Read right before the send.
func (s *Service) CandidatesForAI(ctx context.Context, v Viewer, path AIPath, in SearchScope) ([]MeaningCandidate, error) {
	where, err := meaningScope(in)
	if err != nil {
		return nil, err
	}
	out := []MeaningCandidate{}
	err = s.readForAI(ctx, v, path, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `
			SELECT d.id::text, d.title, left(concat_ws(E'\n\n', nullif(lv.markdown, ''), nullif(e.text, '')), $4)
			FROM kb.documents d
			LEFT JOIN LATERAL (SELECT markdown, file_id FROM kb.versions WHERE document_id = d.id ORDER BY version DESC LIMIT 1) lv ON true
			LEFT JOIN kb.extractions e ON e.file_id = lv.file_id AND e.state = 'done'
			WHERE `+readable("d")+` AND d.owner_id = $2 AND `+where+` AND `+aiVisible("d")+`
			ORDER BY d.updated_at DESC, d.id
			LIMIT $5`, sc.args(MeaningSummaryChars*2, MeaningCandidates)...)
		if err != nil {
			return fmt.Errorf("kb: candidates for AI: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (MeaningCandidate, error) {
			var c MeaningCandidate
			err := r.Scan(&c.ID, &c.Title, &c.Summary)
			c.Summary = cutChars(strings.Join(strings.Fields(c.Summary), " "), MeaningSummaryChars)
			return c, err
		})
		if err != nil {
			return fmt.Errorf("kb: candidates for AI: %w", err)
		}
		return nil
	})
	return out, err
}

// PassagesForAI returns the search passages of those of ids that are v's
// documents in scope AI may read now, in the order of ids: up to
// MeaningPassagesPerDocument per document and MeaningPassagesMax in all,
// each cut to MeaningPassageChars. Read right before the send.
func (s *Service) PassagesForAI(ctx context.Context, v Viewer, path AIPath, in SearchScope, ids []string) ([]MeaningPassage, error) {
	where, err := meaningScope(in)
	if err != nil {
		return nil, err
	}
	clean := cleanIDs(ids)
	out := []MeaningPassage{}
	if len(clean) == 0 {
		return out, nil
	}
	err = s.readForAI(ctx, v, path, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `
			SELECT c.document_id::text, c.anchor, c.heading, left(c.body, $5)
			FROM kb.documents d
			JOIN LATERAL (SELECT document_id, anchor, heading, body, position FROM kb.search_chunks
				WHERE document_id = d.id AND body <> '' ORDER BY position LIMIT $6) c ON true
			WHERE d.id = ANY($4::uuid[]) AND `+readable("d")+` AND d.owner_id = $2 AND `+where+` AND `+aiVisible("d")+`
			ORDER BY c.position`, sc.args(clean, MeaningPassageChars*2, MeaningPassagesPerDocument)...)
		if err != nil {
			return fmt.Errorf("kb: passages for AI: %w", err)
		}
		found, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (MeaningPassage, error) {
			var p MeaningPassage
			err := r.Scan(&p.DocumentID, &p.Anchor, &p.Heading, &p.Text)
			p.Text = cutChars(strings.TrimSpace(p.Text), MeaningPassageChars)
			return p, err
		})
		if err != nil {
			return fmt.Errorf("kb: passages for AI: %w", err)
		}
		for _, id := range clean {
			for _, p := range found {
				if p.DocumentID == id && len(out) < MeaningPassagesMax {
					out = append(out, p)
				}
			}
		}
		return nil
	})
	return out, err
}

// MeaningHitsForAI reads the documents of refs again for v, as search
// hits ordered by relevance: only v's documents in scope that AI may read
// now, one hit per document (its most relevant passage). A machine's
// answer only ranks documents; it never grants one.
func (s *Service) MeaningHitsForAI(ctx context.Context, v Viewer, path AIPath, in SearchScope, refs []MeaningRef) ([]SearchHit, error) {
	where, err := meaningScope(in)
	if err != nil {
		return nil, err
	}
	best := map[string]MeaningRef{}
	var ids []string
	for _, r := range refs {
		id, ok := canonicalUUID(r.DocumentID)
		if !ok {
			continue
		}
		r.DocumentID = id
		if prev, seen := best[id]; !seen || r.Relevance > prev.Relevance {
			if !seen {
				ids = append(ids, id)
			}
			best[id] = r
		}
	}
	out := []SearchHit{}
	if len(ids) == 0 {
		return out, nil
	}
	if len(ids) > MaxAIDocuments {
		return nil, invalid("at most %d documents at once", MaxAIDocuments)
	}
	err = s.readForAI(ctx, v, path, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `
			SELECT `+documentColumns+`
			FROM kb.documents d
			WHERE d.id = ANY($4::uuid[]) AND `+readable("d")+` AND d.owner_id = $2 AND `+where+` AND `+aiVisible("d"), sc.args(ids)...)
		if err != nil {
			return fmt.Errorf("kb: meaning hits: %w", err)
		}
		docs, err := scanDocuments(rows)
		if err != nil {
			return fmt.Errorf("kb: meaning hits: %w", err)
		}
		for _, d := range docs {
			r := best[d.ID]
			hit := SearchHit{Document: d}
			var heading, body string
			err := tx.QueryRow(ctx, `SELECT anchor, heading, left(body, $3) FROM kb.search_chunks
				WHERE document_id = $1 AND anchor = $2 LIMIT 1`, d.ID, r.Anchor, snippetChars*2).Scan(&hit.Anchor, &heading, &body)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("kb: meaning passage: %w", err)
			}
			if err == nil {
				hit.Heading = heading
				if text := cutChars(strings.Join(strings.Fields(body), " "), snippetChars); text != "" {
					hit.Snippet = []SnippetPart{{Text: text}}
				}
			}
			out = append(out, hit)
		}
		slices.SortStableFunc(out, func(a, b SearchHit) int {
			ra, rb := best[a.Document.ID].Relevance, best[b.Document.ID].Relevance
			switch {
			case ra > rb:
				return -1
			case ra < rb:
				return 1
			}
			return slices.Index(ids, a.Document.ID) - slices.Index(ids, b.Document.ID)
		})
		return nil
	})
	return out, err
}

// meaningScope is the condition on the documents row alias d for scope.
func meaningScope(scope SearchScope) (string, error) {
	switch scope {
	case SearchPersonal, "":
		return "d.scope = 'personal'", nil
	case SearchLibrary:
		return "d.scope = 'library'", nil
	case SearchAll:
		return "true", nil
	}
	return "", invalid("scope must be personal, library or all")
}

// cleanIDs keeps the distinct document ids of ids, canonical, in order.
func cleanIDs(ids []string) []string {
	clean := make([]string, 0, len(ids))
	for _, id := range ids {
		if c, ok := canonicalUUID(id); ok && !slices.Contains(clean, c) && len(clean) < MaxAIDocuments {
			clean = append(clean, c)
		}
	}
	return clean
}

// cutChars cuts s to at most n characters, at a character boundary.
func cutChars(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	r := []rune(s)
	return strings.TrimSpace(string(r[:n])) + "…"
}
