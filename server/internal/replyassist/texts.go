package replyassist

import (
	"context"
	"fmt"
	"slices"

	appv1 "app.local/server/gen/app/v1"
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

// storedItem is an open item with what never leaves the server.
type storedItem struct {
	*appv1.OpenItem
	naming
}

// hasAIText reports whether p has AI fields to read.
func (p storedProfile) hasAIText() bool { return p.GetAiSummary() != "" || len(p.GetAiTopics()) > 0 }

// showNames puts the names into the texts of one response, all read by one
// statement, and returns them.
func (s *Service) showNames(ctx context.Context, q querier, owner int64, profiles []storedProfile, items []storedItem, a *storedAnalysis) (peoplenames.Names, error) {
	var ids []int64
	for _, p := range profiles {
		ids = append(ids, p.marked(p.GetAiSummary())...)
	}
	for _, it := range items {
		ids = append(ids, it.marked(it.GetText())...)
	}
	if a != nil && a.marks {
		found, err := namemarks.ResultIDs([]byte(a.GetResultJson()))
		if err != nil {
			return nil, fmt.Errorf("replyassist: people of a result: %w", err)
		}
		ids = append(ids, found...)
	}
	names, err := peoplenames.Load(ctx, q, s.tenantID, owner, ids)
	if err != nil {
		return nil, err
	}
	for _, p := range profiles {
		p.AiSummary = p.show(p.GetAiSummary(), names)
	}
	for _, it := range items {
		it.Text = it.show(it.GetText(), names)
	}
	if a != nil && a.marks {
		shown, err := namemarks.ShowResult([]byte(a.GetResultJson()), names.Of)
		if err != nil {
			return nil, fmt.Errorf("replyassist: names of a result: %w", err)
		}
		a.ResultJson = string(shown)
	}
	return names, nil
}

// openItems is the wire's part of stored.
func openItems(stored []storedItem) []*appv1.OpenItem {
	out := make([]*appv1.OpenItem, len(stored))
	for i, it := range stored {
		out[i] = it.OpenItem
	}
	return out
}

// aiAccess is what a run of a chat may read of the profiles and items it
// would be handed.
type aiAccess struct {
	// withheld are the profiles whose AI fields it neither reads nor
	// changes.
	withheld map[int64]bool
	// nameable: of the people of the profiles and of every text.
	nameable nameable
}

// accessForAI decides it. A run and the notice on the owner's card both ask
// here, so they agree. Read after profiles and items: a chat hidden since
// counts.
func (s *Service) accessForAI(ctx context.Context, q querier, owner, chatID int64, profiles []storedProfile, items []storedItem) (aiAccess, error) {
	people := userIDs(profiles)
	for _, p := range profiles {
		if p.hasAIText() {
			people = append(people, p.people(p.GetAiSummary())...)
		}
	}
	for _, it := range items {
		people = append(people, it.people(it.GetText())...)
	}
	var a aiAccess
	var err error
	if a.nameable, err = s.nameableForAI(ctx, q, owner, chatID, union(people)); err != nil {
		return aiAccess{}, err
	}
	// Those that may be read, not those that may not: a profile removed
	// since it was read is in neither, and stays withheld.
	open, err := idSet(ctx, q, "open profile sources", `
		SELECT p.user_id FROM contact_profiles p WHERE p.owner_id = $1 AND p.user_id = ANY($2) AND NOT `+sourceHidden,
		owner, userIDs(profiles))
	if err != nil {
		return aiAccess{}, err
	}
	a.withheld = map[int64]bool{}
	for _, p := range profiles {
		// Refs of emptied fields keep nothing from being written anew.
		if !open[p.GetUserId()] || p.hasAIText() && !a.nameable.all(p.people(p.GetAiSummary())) {
			a.withheld[p.GetUserId()] = true
		}
	}
	return a, nil
}

// withheldSummaries are the profiles with AI fields a run would not read.
func (a aiAccess) withheldSummaries(profiles []storedProfile) []int64 {
	var out []int64
	for _, p := range profiles {
		if a.withheld[p.GetUserId()] && p.hasAIText() {
			out = append(out, p.GetUserId())
		}
	}
	return out
}

// items are those of items the run may read, at most limit.
func (a aiAccess) items(items []storedItem, limit int) []storedItem {
	var out []storedItem
	for _, it := range items {
		if len(out) < limit && a.nameable.all(it.people(it.GetText())) {
			out = append(out, it)
		}
	}
	return out
}
