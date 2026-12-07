package intelbot

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"app.local/server/internal/botapi/wire"
	"app.local/server/internal/kb"
	"app.local/server/internal/vifold"
)

// /tim searches the owner's own news, accents optional (vifold): the
// security texts and the architecture titles and summaries, the latest
// first, searchPage at a time with a "more" button.
const (
	searchPage = 10
	// searchArchPages bounds the architecture pages read per search.
	searchArchPages = 5
	// queryMax bounds the query kept and shown.
	queryMax = 100
)

// hit is one search result.
type hit struct {
	at   time.Time
	id   int64
	line string
}

// searchHits finds query in v's news, the latest first.
func (s *Service) searchHits(ctx context.Context, v kb.Viewer, c copyText, query string) ([]hit, error) {
	q := vifold.Fold(query)
	intel, err := s.cfg.KB.ListIntel(ctx, v, kb.IntelFilter{})
	if err != nil {
		return nil, err
	}
	var hits []hit
	for _, it := range intel {
		if !it.Unreadable && strings.Contains(vifold.Fold(it.Text), q) {
			hits = append(hits, hit{it.LastSeenAt, it.ID, "🛡 " + c.intelText(it, listTextMax)})
		}
	}
	var before int64
	for range searchArchPages {
		page, err := s.cfg.KB.ListArchItems(ctx, v, kb.ArchItemFilter{BeforeID: before, Limit: kb.ArchItemsPageMax})
		if err != nil {
			return nil, err
		}
		for _, it := range page {
			if !it.Unreadable && strings.Contains(vifold.Fold(it.Title+"\n"+it.Summary+"\n"+it.OriginalTitle), q) {
				hits = append(hits, hit{it.LastSeenAt, it.ID, "🏗 " + c.archLine(it)})
			}
		}
		if len(page) < kb.ArchItemsPageMax {
			break
		}
		before = page[len(page)-1].ID
	}
	slices.SortStableFunc(hits, func(a, b hit) int { return cmp.Or(b.at.Compare(a.at), cmp.Compare(b.id, a.id)) })
	return hits, nil
}

// sendSearch sends the results of query from offset in chatID.
func (s *Service) sendSearch(ctx context.Context, owner, chatID, rid int64, c copyText, query string, offset int) error {
	query = cut(strings.TrimSpace(query), queryMax)
	if strings.TrimSpace(vifold.Fold(query)) == "" {
		_, err := s.send(ctx, chatID, rid, c.searchUsage, nil)
		return err
	}
	hits, err := s.searchHits(ctx, kb.Viewer{UserID: owner}, c, query)
	if err != nil {
		return err
	}
	shown := clean(query, queryMax)
	if offset >= len(hits) {
		_, err := s.send(ctx, chatID, rid, fmt.Sprintf(c.searchNoneF, shown), nil)
		return err
	}
	page := hits[offset:min(len(hits), offset+searchPage)]
	lines := []string{fmt.Sprintf(c.searchHeadF, shown, offset+1, offset+len(page), len(hits))}
	for i, h := range page {
		lines = append(lines, "", fmt.Sprintf("%d. %s", offset+i+1, h.line))
	}
	var markup *wire.ReplyMarkup
	if next := offset + len(page); next < len(hits) {
		markup = keyboard([]wire.InlineButton{callbackButton(c.btnMore, s.dataMore(owner, query, next))})
	}
	_, err = s.send(ctx, chatID, rid, joinListLines(lines), markup)
	return err
}
