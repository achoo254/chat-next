package kb

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"app.local/server/internal/search"
	"app.local/server/internal/vifold"
	"github.com/jackc/pgx/v5"
	"golang.org/x/text/unicode/norm"
)

// searchRules is the version of the indexing rules: the vifold tokens, the
// accent words, the weights and the passages. Changing any of them must
// raise it, and every document is indexed again (ADR 0005).
const searchRules = 1

// Bounds of the document vector. PostgreSQL refuses a tsvector whose words
// together pass 1 MiB (a spreadsheet of 50,000 distinct codes does); the
// vector is cut into parts well under it, and words past the last part are
// left out and reported (search_state.truncated) instead of failing the
// write.
const (
	partLexemeBytes = 256 << 10
	maxParts        = 8
	// maxPositions is how many positions PostgreSQL keeps per word, and
	// maxPosition the highest it stores.
	maxPositions = 255
	maxPosition  = 16383
	// maxSuggestWords bounds the words one document gives "did you mean".
	maxSuggestWords = 5000
)

// Weights of where a word stands.
const (
	weightTitle   = 'A'
	weightHeading = 'B'
	weightBody    = 'D'
)

// lowerNFC lower-cases text in composed form, keeping its accents.
func lowerNFC(text string) string { return strings.ToLower(norm.NFC.String(text)) }

// accentWords are the words of text that carry a mark, lower case NFC,
// each prefixed with "=": the lexemes the exact-accent rank matches. They
// never collide with vifold tokens, which hold no "=".
func accentWords(text string) []string {
	var out []string
	for _, w := range strings.FieldsFunc(lowerNFC(text), func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsNumber(r) && !unicode.Is(unicode.Mn, r)
	}) {
		if vifold.Fold(w) != w {
			if lex, _ := search.CapLexeme("=" + w); lex != "" {
				out = append(out, lex)
			}
		}
	}
	return out
}

// vector builds the text form of a tsvector from words and their
// positions, without the text search parser.
type vector struct {
	pos   int
	order []string
	words map[string][]string
}

func newVector() *vector { return &vector{words: map[string][]string{}} }

// add puts tokens at the next positions with weight w (0: no position).
func (v *vector) add(tokens []string, w byte) {
	for _, t := range tokens {
		lex, _ := search.CapLexeme(t)
		if lex == "" {
			continue
		}
		ps, seen := v.words[lex]
		if !seen {
			v.order = append(v.order, lex)
		}
		if w == 0 {
			if !seen {
				v.words[lex] = nil
			}
			continue
		}
		v.pos++
		if len(ps) < maxPositions {
			p := strconv.Itoa(min(v.pos, maxPosition))
			if w != weightBody {
				p += string(w)
			}
			v.words[lex] = append(ps, p)
		}
	}
}

var tsvQuote = strings.NewReplacer(`\`, `\\`, `'`, `''`)

func (v *vector) entry(lex string) string {
	e := "'" + tsvQuote.Replace(lex) + "'"
	if ps := v.words[lex]; len(ps) > 0 {
		e += ":" + strings.Join(ps, ",")
	}
	return e
}

// parts returns the vector cut into parts of at most partLexemeBytes of
// words each, at most maxParts, and whether words were left out.
func (v *vector) parts() (parts []string, truncated bool) {
	var b strings.Builder
	size := 0
	for _, lex := range v.order {
		if size > 0 && size+len(lex) > partLexemeBytes {
			parts = append(parts, b.String())
			b.Reset()
			size = 0
			if len(parts) == maxParts {
				return parts, true
			}
		}
		if size > 0 {
			b.WriteByte(' ')
		}
		b.WriteString(v.entry(lex))
		size += len(lex)
	}
	if size > 0 || len(parts) == 0 {
		parts = append(parts, b.String())
	}
	return parts, false
}

// text is the whole vector in one (a passage or a title, always small).
func (v *vector) text() string {
	entries := make([]string, len(v.order))
	for i, lex := range v.order {
		entries[i] = v.entry(lex)
	}
	return strings.Join(entries, " ")
}

// indexSource is what one document's index is made of.
type indexSource struct {
	title, lang string
	version     int
	tags        []string
	// text is the latest version's Markdown, then the visible text of its
	// file when one was extracted.
	text string
}

// built is the index rows of one document.
type built struct {
	parts     []string
	truncated bool
	titleTSV  string
	chunks    []chunk
	chunkTSV  []string
	words     []string
}

func buildIndex(src indexSource) built {
	doc := newVector()
	doc.add(vifold.Tokens(src.title), weightTitle)
	for _, t := range src.tags {
		doc.add(vifold.Tokens(t), weightHeading)
	}
	out := built{chunks: chunksOf(src.text, src.lang)}
	lastHeading := ""
	for _, c := range out.chunks {
		cv := newVector()
		if c.heading != "" {
			ht := vifold.Tokens(c.heading)
			cv.add(ht, weightHeading)
			if c.heading != lastHeading {
				doc.add(ht, weightHeading)
				lastHeading = c.heading
			}
			cv.add(accentWords(c.heading), 0)
		}
		bt := vifold.Tokens(c.body)
		cv.add(bt, weightBody)
		cv.add(accentWords(c.body), 0)
		doc.add(bt, weightBody)
		out.chunkTSV = append(out.chunkTSV, cv.text())
	}
	out.parts, out.truncated = doc.parts()
	tv := newVector()
	tv.add(vifold.Tokens(src.title), 0)
	tv.add(accentWords(src.title), 0)
	out.titleTSV = tv.text()
	out.words = suggestWords(src.title + "\n" + src.text)
	return out
}

// suggestWords are the distinct words of text that "did you mean" may
// offer: 3 to 40 characters with a letter.
func suggestWords(text string) []string {
	seen := map[string]bool{}
	var out []string
	for _, t := range vifold.Tokens(text) {
		n := utf8.RuneCountInString(t)
		if n < 3 || n > 40 || seen[t] || !strings.ContainsFunc(t, unicode.IsLetter) {
			continue
		}
		seen[t] = true
		out = append(out, t)
		if len(out) == maxSuggestWords {
			break
		}
	}
	return out
}

// reindex writes the search rows of document id from its latest version,
// in the caller's transaction: every write of content calls it, so the
// index always holds what was committed with it.
func (s *Service) reindex(ctx context.Context, tx pgx.Tx, id string) error {
	var src indexSource
	var markdown, extracted string
	err := tx.QueryRow(ctx, `
		SELECT d.title, d.lang, coalesce(v.version, 0), coalesce(v.markdown, ''), coalesce(e.text, ''),
			ARRAY(SELECT t.tag FROM kb.tags t WHERE t.document_id = d.id ORDER BY t.tag)
		FROM kb.documents d
		LEFT JOIN LATERAL (SELECT version, markdown, file_id FROM kb.versions WHERE document_id = d.id ORDER BY version DESC LIMIT 1) v ON true
		LEFT JOIN kb.extractions e ON e.file_id = v.file_id AND e.state = 'done'
		WHERE d.id = $1`, id).Scan(&src.title, &src.lang, &src.version, &markdown, &extracted, &src.tags)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("kb: read for index: %w", err)
	}
	src.text = markdown
	if extracted != "" {
		if src.text != "" {
			src.text += "\n\n"
		}
		src.text += extracted
	}
	b := buildIndex(src)
	for _, q := range []string{
		`DELETE FROM kb.search_parts WHERE document_id = $1`,
		`DELETE FROM kb.search_chunks WHERE document_id = $1`,
		`DELETE FROM kb.suggest_words WHERE document_id = $1`,
	} {
		if _, err := tx.Exec(ctx, q, id); err != nil {
			return fmt.Errorf("kb: clear index: %w", err)
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO kb.search_parts (document_id, part, tsv)
		SELECT $1, p.n - 1, p.v::tsvector FROM unnest($2::text[]) WITH ORDINALITY AS p (v, n)`, id, b.parts); err != nil {
		return fmt.Errorf("kb: index document: %w", err)
	}
	if len(b.chunks) > 0 {
		anchors := make([]string, len(b.chunks))
		headings := make([]string, len(b.chunks))
		bodies := make([]string, len(b.chunks))
		for i, c := range b.chunks {
			anchors[i], headings[i], bodies[i] = c.anchor, c.heading, c.body
		}
		if _, err := tx.Exec(ctx, `INSERT INTO kb.search_chunks (document_id, position, anchor, heading, body, tsv)
			SELECT $1, c.n - 1, c.a, c.h, c.b, c.v::tsvector
			FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) WITH ORDINALITY AS c (a, h, b, v, n)`,
			id, anchors, headings, bodies, b.chunkTSV); err != nil {
			return fmt.Errorf("kb: index passages: %w", err)
		}
	}
	if len(b.words) > 0 {
		if _, err := tx.Exec(ctx, `INSERT INTO kb.suggest_words (document_id, word) SELECT $1, unnest($2::text[])`, id, b.words); err != nil {
			return fmt.Errorf("kb: index words: %w", err)
		}
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO kb.search_state (document_id, rules, version, title_tsv, truncated, indexed_at)
		VALUES ($1, $2, $3, $4::tsvector, $5, $6)
		ON CONFLICT (document_id) DO UPDATE SET rules = EXCLUDED.rules, version = EXCLUDED.version,
			title_tsv = EXCLUDED.title_tsv, truncated = EXCLUDED.truncated, indexed_at = EXCLUDED.indexed_at`,
		id, searchRules, src.version, b.titleTSV, b.truncated, s.now()); err != nil {
		return fmt.Errorf("kb: index state: %w", err)
	}
	return nil
}

// reindexBatch is how many documents one round of IndexStale writes.
const reindexBatch = 50

// IndexStale indexes documents that have no index under the current rules
// (written before the rules changed, or by a path that does not index,
// such as a restore), up to one batch; it returns how many it indexed.
// Housekeeping calls it until none is left.
func (s *Service) IndexStale(ctx context.Context) (int, error) {
	n := 0
	err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT d.id::text FROM kb.documents d
			LEFT JOIN kb.search_state st ON st.document_id = d.id
			WHERE d.tenant_id = $1 AND (st.document_id IS NULL OR st.rules <> $2
				OR st.version <> coalesce((SELECT max(v.version) FROM kb.versions v WHERE v.document_id = d.id), 0))
			ORDER BY d.id LIMIT $3 FOR UPDATE OF d SKIP LOCKED`, s.tenantID, searchRules, reindexBatch)
		if err != nil {
			return fmt.Errorf("kb: stale index: %w", err)
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return fmt.Errorf("kb: stale index: %w", err)
		}
		for _, id := range ids {
			if err := s.reindex(ctx, tx, id); err != nil {
				return err
			}
		}
		n = len(ids)
		return nil
	})
	return n, err
}
