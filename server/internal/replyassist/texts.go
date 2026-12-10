package replyassist

import (
	"context"
	"slices"

	"app.local/server/internal/namemarks"
	"app.local/server/internal/peoplenames"
	"github.com/jackc/pgx/v5"
)

// readOnly reads a whole response from one snapshot.
var readOnly = pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead}

// naming is what is stored with a text of who it names; it never leaves the
// server.
type naming struct {
	// Marks: the text holds name marks.
	Marks bool
	// Refs are people it names, marked or not.
	Refs []int64
}

// marked lists the people marked in text.
func (n naming) marked(text string) []int64 {
	if !n.Marks {
		return nil
	}
	return namemarks.IDs(text)
}

// people lists everyone text is known to name.
func (n naming) people(text string) []int64 { return union(n.Refs, n.marked(text)) }

// show is text with the names.
func (n naming) show(text string, names peoplenames.Names) string {
	if !n.Marks {
		return text
	}
	return namemarks.Show(text, names.Of)
}

// edited is the naming of a text the owner wrote in place of text: theirs
// is shown as it is, and everyone the old one named still counts.
func (n naming) edited(text string) naming { return naming{Refs: n.people(text)} }

// union is the ids of lists, each once, in order; never nil.
func union(lists ...[]int64) []int64 {
	out := slices.Concat(lists...)
	slices.Sort(out)
	return append([]int64{}, slices.Compact(out)...)
}

// hasAIText reports whether p has AI fields to read.
func (p storedProfile) hasAIText() bool { return p.GetAiSummary() != "" || len(p.GetAiTopics()) > 0 }

// showNames puts the names into the AI summaries of profiles, all read by
// one statement.
func (s *Service) showNames(ctx context.Context, q querier, owner int64, profiles []storedProfile) error {
	var ids []int64
	for _, p := range profiles {
		ids = append(ids, p.marked(p.GetAiSummary())...)
	}
	names, err := peoplenames.Load(ctx, q, s.tenantID, owner, ids)
	if err != nil {
		return err
	}
	for _, p := range profiles {
		p.AiSummary = p.show(p.GetAiSummary(), names)
	}
	return nil
}
