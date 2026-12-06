package kb

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"app.local/server/internal/search"
	"app.local/server/internal/vifold"
	"github.com/jackc/pgx/v5"
	"github.com/rivo/uniseg"
	"golang.org/x/text/unicode/norm"
)

// SearchScope is what a search looks through. Every scope holds only the
// viewer's own documents.
type SearchScope string

// The search scopes; personal is the default.
const (
	SearchPersonal SearchScope = "personal"
	SearchLibrary  SearchScope = "library"
	SearchAll      SearchScope = "all"
)

// Bounds of a search.
const (
	MaxQueryChars     = 200
	MaxQueryTokens    = 8
	SearchPageDefault = 20
	SearchPageMax     = 50
	// MaxSearchOffset bounds paging: past it, a narrower query is the way.
	MaxSearchOffset = 500
	// snippetChars is about how long an excerpt is.
	snippetChars = 240
	// A query of two words or more whose first page holds fewer than
	// nearBelow documents with every word also gets up to nearMax documents
	// holding at least half of its words (rounded up), as a separate group.
	nearBelow = 5
	nearMax   = 10
)

// SearchRequest is one page of a search.
type SearchRequest struct {
	Query string
	Scope SearchScope
	// CollectionID narrows the search to one collection of the viewer
	// (empty: anywhere).
	CollectionID string
	Limit        int
	Offset       int
}

// SnippetPart is a run of an excerpt; Match marks the words the query
// found. The client shows the parts as text, never as markup.
type SnippetPart struct {
	Text  string `json:"text"`
	Match bool   `json:"match"`
}

// SearchHit is a document that matches, and its best passage.
type SearchHit struct {
	Document Document      `json:"document"`
	Anchor   string        `json:"anchor"`
	Heading  string        `json:"heading"`
	Snippet  []SnippetPart `json:"snippet"`
	// Exact: a passage or the title holds the query's accented words as
	// they were typed.
	Exact bool `json:"exact"`
}

// SearchPage is one page of hits. NextOffset is 0 on the last page.
// Suggestion is set when nothing matched and words of public documents
// come close to what was typed ("did you mean"); the query itself is never
// changed. Near, on the first page only, holds documents with some but not
// all of the query's words (see nearBelow), most words first; their
// excerpts mark the words they hold.
type SearchPage struct {
	Hits       []SearchHit `json:"hits"`
	NextOffset int         `json:"next_offset"`
	Suggestion string      `json:"suggestion,omitempty"`
	Near       []SearchHit `json:"near,omitempty"`
}

// nearNeed is how many words of a query of n words a near hit holds at
// least: half, rounded up. Below two words there is no near group.
func nearNeed(n int) int {
	if n < 2 {
		return 0
	}
	return (n + 1) / 2
}

// parsedQuery is a query as the index sees it.
type parsedQuery struct {
	tokens []string
	accent []string
}

func parseSearchQuery(text string) (parsedQuery, error) {
	text = strings.TrimSpace(text)
	if !utf8.ValidString(text) || utf8.RuneCountInString(text) > MaxQueryChars {
		return parsedQuery{}, invalid("the query must be valid text of at most %d characters", MaxQueryChars)
	}
	q := parsedQuery{tokens: vifold.Tokens(text), accent: accentWords(text)}
	if len(q.tokens) > MaxQueryTokens {
		return parsedQuery{}, invalid("the query has more than %d words", MaxQueryTokens)
	}
	return q, nil
}

// tsAny is the tsquery that any token matches (for the rank), the last
// token a prefix.
func tsAny(tokens []string) string {
	parts := make([]string, len(tokens))
	for i := range tokens {
		parts[i] = search.TSQuery(tokens[i : i+1])
		if i < len(tokens)-1 {
			parts[i] = strings.TrimSuffix(parts[i], ":*")
		}
	}
	return strings.Join(parts, " | ")
}

// tsAll is the tsquery of every token, the last a prefix.
func tsAll(tokens []string) string { return search.TSQuery(tokens) }

// tsToken is the tsquery of token i of tokens alone (a prefix when last).
func tsToken(tokens []string, i int) string {
	q := search.TSQuery(tokens[i : i+1])
	if i < len(tokens)-1 {
		q = strings.TrimSuffix(q, ":*")
	}
	return q
}

// tsExact is the tsquery of a passage (or title) that holds every word of
// q and its accented words as typed: judged per passage, since a document
// with the accented word somewhere else must not rank as exact.
func tsExact(q parsedQuery) string {
	return tsAll(q.tokens) + " & " + strings.TrimSuffix(search.TSQuery(q.accent), ":*")
}

// Search looks through v's own documents. The read rule and the scope are
// part of the query itself; a document of anyone else never comes back,
// nor anything of it in the excerpt or the suggestion.
func (s *Service) Search(ctx context.Context, v Viewer, req SearchRequest) (SearchPage, error) {
	return s.search(ctx, v, req, false)
}

func (s *Service) search(ctx context.Context, v Viewer, req SearchRequest, forAI bool) (SearchPage, error) {
	if v.guest() {
		return SearchPage{}, ErrForbidden
	}
	if req.Scope == "" {
		req.Scope = SearchPersonal
	}
	if req.Scope != SearchPersonal && req.Scope != SearchLibrary && req.Scope != SearchAll {
		return SearchPage{}, invalid("scope must be personal, library or all")
	}
	if req.Limit <= 0 {
		req.Limit = SearchPageDefault
	}
	req.Limit = min(req.Limit, SearchPageMax)
	if req.Offset < 0 || req.Offset > MaxSearchOffset {
		return SearchPage{}, invalid("offset must be 0 to %d", MaxSearchOffset)
	}
	q, err := parseSearchQuery(req.Query)
	if err != nil {
		return SearchPage{}, err
	}
	if req.CollectionID != "" {
		id, ok := canonicalUUID(req.CollectionID)
		if !ok {
			return SearchPage{}, invalid("collection must be a collection id")
		}
		req.CollectionID = id
	}
	page := SearchPage{Hits: []SearchHit{}}
	if len(q.tokens) == 0 {
		return page, nil
	}
	err = s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		if forAI && !sc.others {
			// Under the hold, or before the privacy log is applied, AI
			// reads nothing.
			return fmt.Errorf("%w: AI is off", ErrClosed)
		}
		hits, more, err := s.searchDocuments(ctx, tx, sc, req, q, forAI, false)
		if err != nil {
			return err
		}
		page.Hits = hits
		if more {
			page.NextOffset = req.Offset + req.Limit
		}
		if req.Offset == 0 && !more && len(hits) < nearBelow && nearNeed(len(q.tokens)) > 0 && !forAI {
			near := req
			near.Limit = nearMax
			if page.Near, _, err = s.searchDocuments(ctx, tx, sc, near, q, false, true); err != nil {
				return err
			}
		}
		if len(hits) == 0 && req.Offset == 0 && sc.others && !forAI {
			page.Suggestion, err = suggest(ctx, tx, s.tenantID, q.tokens)
		}
		return err
	})
	if err != nil {
		return SearchPage{}, err
	}
	return page, nil
}

// searchDocuments is a page of the viewer's documents holding every word
// of q or, when near, holding at least nearNeed of them but not all.
func (s *Service) searchDocuments(ctx context.Context, tx pgx.Tx, sc scope, req SearchRequest, q parsedQuery, forAI, near bool) ([]SearchHit, bool, error) {
	args := sc.args()
	arg := func(x any) string {
		args = append(args, x)
		return "$" + strconv.Itoa(len(args))
	}
	where := []string{readable("d"), "d.owner_id = $2"}
	switch req.Scope {
	case SearchPersonal:
		where = append(where, "d.scope = 'personal'")
	case SearchLibrary:
		where = append(where, "d.scope = 'library'")
	}
	if req.CollectionID != "" {
		where = append(where, "d.collection_id = "+arg(req.CollectionID)+"::uuid")
	}
	if forAI {
		where = append(where, aiVisible("d"))
	}
	// A word is held when it is in any part of the document. A hit holds
	// every word; a near hit holds at least nearNeed and not all.
	held := make([]string, len(q.tokens))
	for i := range q.tokens {
		held[i] = `EXISTS (SELECT 1 FROM kb.search_parts p WHERE p.document_id = d.id AND p.tsv @@ ` + arg(tsToken(q.tokens, i)) + `::tsquery)`
	}
	order := ""
	if near {
		count := "(" + strings.Join(held, ")::int + (") + ")::int"
		where = append(where, count+" >= "+arg(nearNeed(len(q.tokens))), count+" < "+arg(len(q.tokens)))
		order = count + " DESC, "
	} else {
		where = append(where, held...)
	}
	anyQ := arg(tsAny(q.tokens))
	exact := "false"
	if len(q.accent) > 0 {
		acc := arg(tsExact(q))
		exact = `(st.title_tsv @@ ` + acc + `::tsquery OR EXISTS (SELECT 1 FROM kb.search_chunks c WHERE c.document_id = d.id AND c.tsv @@ ` + acc + `::tsquery))`
	}
	sql := `SELECT ` + documentColumns + `, ` + exact + ` AS exact
		FROM kb.documents d JOIN kb.search_state st ON st.document_id = d.id
		WHERE ` + strings.Join(where, " AND ") + `
		ORDER BY ` + order + `exact DESC, (SELECT sum(ts_rank(p.tsv, ` + anyQ + `::tsquery)) FROM kb.search_parts p WHERE p.document_id = d.id) DESC,
			d.updated_at DESC, d.id
		LIMIT ` + arg(req.Limit+1) + ` OFFSET ` + arg(req.Offset)
	rows, err := tx.Query(ctx, sql, args...)
	if err != nil {
		return nil, false, fmt.Errorf("kb: search: %w", err)
	}
	hits := []SearchHit{}
	for rows.Next() {
		var h SearchHit
		var scope string
		d := &h.Document
		if err := rows.Scan(&d.ID, &d.OwnerID, &scope, &d.CollectionID, &d.Title, &d.Kind, &d.Lang,
			&d.TranslationGroupID, &d.IsPublic, &d.Indexable, &d.HiddenFromAI, &d.AuthorName,
			&d.SortOrder, &d.Version, &d.Tags, &d.CreatedAt, &d.UpdatedAt, &d.DeletedAt, &d.File,
			&d.Origin, &d.OriginRef, &d.AIModel, &d.Confidence, &d.ReviewedAt, &h.Exact); err != nil {
			rows.Close()
			return nil, false, fmt.Errorf("kb: search: %w", err)
		}
		d.Scope = Scope(scope)
		if d.Tags == nil {
			d.Tags = []string{}
		}
		hits = append(hits, h)
	}
	if err := rows.Err(); err != nil {
		return nil, false, fmt.Errorf("kb: search: %w", err)
	}
	more := len(hits) > req.Limit
	hits = hits[:min(len(hits), req.Limit)]
	if err := bestPassages(ctx, tx, hits, q); err != nil {
		return nil, false, err
	}
	return hits, more, nil
}

// bestPassages fills the excerpt of each hit from its best passage: one
// with the accented words, then one with every word, then the best ranked,
// the earliest first. The hits are the viewer's own documents already.
func bestPassages(ctx context.Context, tx pgx.Tx, hits []SearchHit, q parsedQuery) error {
	if len(hits) == 0 {
		return nil
	}
	ids := make([]string, len(hits))
	for i, h := range hits {
		ids[i] = h.Document.ID
	}
	// Without accented words no passage is exact; a constant would not
	// order, so the order goes by every word first.
	accOrder := "c.tsv @@ $3::tsquery"
	args := []any{ids, tsAny(q.tokens), tsAll(q.tokens)}
	if len(q.accent) > 0 {
		args = append(args, tsExact(q))
		accOrder = "c.tsv @@ $4::tsquery"
	}
	rows, err := tx.Query(ctx, `
		SELECT DISTINCT ON (c.document_id) c.document_id::text, c.anchor, c.heading, c.body
		FROM kb.search_chunks c
		WHERE c.document_id = ANY($1::uuid[]) AND c.tsv @@ $2::tsquery
		ORDER BY c.document_id, `+accOrder+` DESC, c.tsv @@ $3::tsquery DESC, ts_rank(c.tsv, $2::tsquery) DESC, c.position`, args...)
	if err != nil {
		return fmt.Errorf("kb: search passages: %w", err)
	}
	defer rows.Close()
	at := map[string]int{}
	for i, h := range hits {
		at[h.Document.ID] = i
	}
	for rows.Next() {
		var id, anchor, heading, body string
		if err := rows.Scan(&id, &anchor, &heading, &body); err != nil {
			return fmt.Errorf("kb: search passages: %w", err)
		}
		i := at[id]
		hits[i].Anchor, hits[i].Heading = anchor, heading
		hits[i].Snippet = snippet(body, q.tokens)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("kb: search passages: %w", err)
	}
	for i := range hits {
		if hits[i].Snippet == nil {
			hits[i].Snippet = []SnippetPart{}
		}
	}
	return nil
}

// matches reports whether a word of the text is one the query found: a
// token, or the start of the last (what is being typed).
func matches(word string, tokens []string) bool {
	f := vifold.Fold(word)
	if f == "" {
		return false
	}
	for i, t := range tokens {
		if f == t || (i == len(tokens)-1 && strings.HasPrefix(f, t)) {
			return true
		}
	}
	return false
}

// snippet cuts an excerpt of about snippetChars around the first word the
// query found in body, and marks every such word. Words are matched by
// their folded form, so "cau hinh mang" marks "Cấu hình mạng".
func snippet(body string, tokens []string) []SnippetPart {
	body = norm.NFC.String(body)
	type word struct {
		start, end int
		match      bool
	}
	var words []word
	first := -1
	offset, state := 0, -1
	for rest := body; len(rest) > 0; {
		var w string
		w, rest, state = uniseg.FirstWordInString(rest, state)
		m := matches(w, tokens)
		if m && first < 0 {
			first = offset
		}
		words = append(words, word{offset, offset + len(w), m})
		offset += len(w)
	}
	if first < 0 {
		first = 0
	}
	// Start a third of the excerpt before the first match, on a word.
	start := first
	for back := snippetChars / 3; back > 0 && start > 0; back-- {
		_, size := utf8.DecodeLastRuneInString(body[:start])
		start -= size
	}
	end := start
	for n := 0; n < snippetChars && end < len(body); n++ {
		_, size := utf8.DecodeRuneInString(body[end:])
		end += size
	}
	var parts []SnippetPart
	push := func(text string, match bool) {
		if text == "" {
			return
		}
		if l := len(parts); l > 0 && parts[l-1].Match == match {
			parts[l-1].Text += text
			return
		}
		parts = append(parts, SnippetPart{Text: text, Match: match})
	}
	cutStart, cutEnd := -1, -1
	for _, w := range words {
		if w.end <= start || w.start >= end {
			continue
		}
		if cutStart < 0 {
			cutStart = w.start
		}
		cutEnd = w.end
		if text := body[w.start:w.end]; !markdownMarks(text) {
			push(text, w.match)
		}
	}
	if len(parts) == 0 {
		return []SnippetPart{}
	}
	// Whitespace runs collapse, so a passage of a table reads as a line.
	for i := range parts {
		parts[i].Text = spaceRuns.ReplaceAllString(parts[i].Text, " ")
	}
	if cutStart > 0 {
		parts = append([]SnippetPart{{Text: "… "}}, parts...)
	}
	if cutEnd < len(body) {
		parts = append(parts, SnippetPart{Text: " …"})
	}
	return parts
}

var spaceRuns = regexp.MustCompile(`\s+`)

// markdownMarks reports whether text is only emphasis, code, strike or
// heading marks (**, __, `, ~~, #): an excerpt shows the words, not the
// marks around them. A word that merely holds one (snake_case) is not.
func markdownMarks(text string) bool {
	return text != "" && strings.Trim(text, "*_`~#") == ""
}

// suggestEligible is the condition on the documents row d whose words
// "did you mean" may offer: public, not in the trash, its owner's account
// not being deleted, not hidden from AI and not an AI memory. Words of
// private documents, documents shared only by a secret link, files' names
// and searches people made never count.
const suggestEligible = `d.tenant_id = $1 AND d.is_public AND d.deleted_at IS NULL
	AND EXISTS (SELECT 1 FROM public.users o WHERE o.id = d.owner_id AND o.deletion_requested_at IS NULL AND o.deleted_at IS NULL)
	AND NOT EXISTS (SELECT 1 FROM kb.collections mc WHERE mc.id = d.collection_id AND mc.purpose = 'memory')
	AND NOT kb.ai_hidden(d.id)`

// suggest returns the query with each word that no public document holds
// replaced by the closest word one does, or "" when no word changes. It
// runs on the server alone, without AI.
func suggest(ctx context.Context, tx pgx.Tx, tenantID string, tokens []string) (string, error) {
	out := make([]string, len(tokens))
	changed := false
	for i, t := range tokens {
		out[i] = t
		if utf8.RuneCountInString(t) < 3 {
			continue
		}
		var known bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.suggest_words w JOIN kb.documents d ON d.id = w.document_id
			WHERE w.word = $2 AND `+suggestEligible+`)`, tenantID, t).Scan(&known); err != nil {
			return "", fmt.Errorf("kb: suggest: %w", err)
		}
		if known {
			continue
		}
		rows, err := tx.Query(ctx, `SELECT w.word FROM kb.suggest_words w JOIN kb.documents d ON d.id = w.document_id
			WHERE w.word % $2 AND `+suggestEligible+`
			GROUP BY w.word ORDER BY max(similarity(w.word, $2)) DESC, w.word LIMIT 10`, tenantID, t)
		if err != nil {
			return "", fmt.Errorf("kb: suggest: %w", err)
		}
		candidates, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return "", fmt.Errorf("kb: suggest: %w", err)
		}
		limit := 2
		if utf8.RuneCountInString(t) <= 4 {
			limit = 1
		}
		best, bestDist := "", limit+1
		for _, c := range candidates {
			if d := editDistance(t, c); d < bestDist {
				best, bestDist = c, d
			}
		}
		if best != "" {
			out[i] = best
			changed = true
		}
	}
	if !changed {
		return "", nil
	}
	return strings.Join(out, " "), nil
}

// editDistance is the optimal string alignment distance of a and b: the
// fewest insertions, deletions, substitutions and swaps of two neighbours.
func editDistance(a, b string) int {
	ra, rb := []rune(a), []rune(b)
	d := make([][]int, len(ra)+1)
	for i := range d {
		d[i] = make([]int, len(rb)+1)
		d[i][0] = i
	}
	for j := range rb {
		d[0][j+1] = j + 1
	}
	for i := 1; i <= len(ra); i++ {
		for j := 1; j <= len(rb); j++ {
			cost := 1
			if ra[i-1] == rb[j-1] {
				cost = 0
			}
			d[i][j] = min(d[i-1][j]+1, d[i][j-1]+1, d[i-1][j-1]+cost)
			if i > 1 && j > 1 && ra[i-1] == rb[j-2] && ra[i-2] == rb[j-1] {
				d[i][j] = min(d[i][j], d[i-2][j-2]+1)
			}
		}
	}
	return d[len(ra)][len(rb)]
}
