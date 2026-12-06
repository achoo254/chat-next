package kb

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// The Vietnamese of the architecture news (migration 0019): the owner reads
// the news in Vietnamese, so the chosen reader machine has its AI write a
// Vietnamese title and summary for each item. It asks for the items not
// translated yet (ArchItemsToTranslate, the newest first) and hands back their
// Vietnamese (TranslateArchItems); the article's own title is then kept in
// original_title_sealed and shown small under the Vietnamese one. An item is
// translated once: a second translation of the same item changes nothing,
// unless its first source sent its text again (AddArchItems then clears the
// original title).

// Bounds of the translation calls.
const (
	// ArchTranslateBatchMax is the most items one call asks for or hands back.
	ArchTranslateBatchMax = 10
)

// ArchItemToTranslate is an item still in its article's own words.
type ArchItemToTranslate struct {
	Key         string `json:"item_key"`
	Kind        string `json:"kind"`
	Title       string `json:"title"`
	Summary     string `json:"summary"`
	PrimaryURL  string `json:"primary_url"`
	PrimaryHost string `json:"primary_host"`
}

// ArchTranslation is the Vietnamese of one item, and the article's own title
// when the machine found a better one than the title kept (the article
// page's title rather than a post's first line); "" keeps the title kept.
type ArchTranslation struct {
	Key           string `json:"item_key"`
	Title         string `json:"title"`
	Summary       string `json:"summary"`
	OriginalTitle string `json:"original_title,omitempty"`
}

// ArchTranslated says how many items TranslateArchItems translated; the
// others were translated already, rewritten since, or gone.
type ArchTranslated struct {
	Translated int `json:"translated"`
	Skipped    int `json:"skipped"`
}

func (t *ArchTranslation) check() error {
	var err error
	if t.Key, err = intelLine("item_key", t.Key, archItemKeyMinRunes, archItemKeyMaxRunes); err != nil {
		return err
	}
	if t.Title, err = intelLine("title", cutRunes(strings.TrimSpace(t.Title), archItemTitleMax), 1, archItemTitleMax); err != nil {
		return err
	}
	if strings.TrimSpace(t.OriginalTitle) != "" {
		if t.OriginalTitle, err = intelLine("original_title", cutRunes(strings.TrimSpace(t.OriginalTitle), archItemTitleMax), 1, archItemTitleMax); err != nil {
			return err
		}
	} else {
		t.OriginalTitle = ""
	}
	t.Summary = strings.TrimSpace(t.Summary)
	if !utf8.ValidString(t.Summary) {
		return invalid("summary must be valid UTF-8")
	}
	if n := utf8.RuneCountInString(t.Summary); n < 1 || n > archItemSummaryMax {
		return invalid("summary must be 1 to %d characters", archItemSummaryMax)
	}
	return nil
}

// ArchItemsToTranslate lists up to limit items of v not translated yet, the
// newest first, for the reader machineID; ErrArchNotReader for any other
// machine. An item whose texts no longer open is left out.
func (s *Service) ArchItemsToTranslate(ctx context.Context, v Viewer, machineID int64, limit int) ([]ArchItemToTranslate, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	if s.arch == nil {
		return nil, errArchNoKey
	}
	if machineID <= 0 {
		return nil, invalid("machine id must be a positive integer")
	}
	if limit <= 0 || limit > ArchTranslateBatchMax {
		return nil, invalid("limit must be 1 to %d", ArchTranslateBatchMax)
	}
	out := []ArchItemToTranslate{}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var reader bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.arch_settings r WHERE `+archReaderCondition+`)`,
			sc.viewer, machineID, s.tenantID).Scan(&reader); err != nil {
			return fmt.Errorf("kb: architecture reader: %w", err)
		}
		if !reader {
			return ErrArchNotReader
		}
		// A few more than asked, so items whose texts no longer open do not shorten the answer much.
		rows, err := tx.Query(ctx, `SELECT item_key, kind, title_sealed, summary_sealed, primary_url, primary_host FROM kb.arch_items
			WHERE owner_id = $1 AND original_title_sealed IS NULL ORDER BY id DESC LIMIT $2`, sc.viewer, limit*2)
		if err != nil {
			return fmt.Errorf("kb: architecture news to translate: %w", err)
		}
		type row struct {
			key, kind, url, host string
			title, summary       []byte
		}
		list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
			var x row
			err := r.Scan(&x.key, &x.kind, &x.title, &x.summary, &x.url, &x.host)
			return x, err
		})
		if err != nil {
			return fmt.Errorf("kb: architecture news to translate: %w", err)
		}
		for _, r := range list {
			if len(out) == limit {
				break
			}
			aad := archAAD(sc.viewer, r.key)
			t, terr := s.arch.title.Open(r.title, aad)
			m, merr := s.arch.summary.Open(r.summary, aad)
			if terr != nil || merr != nil {
				continue
			}
			out = append(out, ArchItemToTranslate{Key: r.key, Kind: r.kind, Title: string(t), Summary: string(m), PrimaryURL: r.url, PrimaryHost: r.host})
		}
		return nil
	})
	return out, err
}

// TranslateArchItems keeps the Vietnamese title and summary of items of v
// handed over by the reader machineID: each item still in its article's own
// words takes them, and its own title moves to the original title. The whole
// batch is checked before anything is written; opID makes the call run once.
func (s *Service) TranslateArchItems(ctx context.Context, v Viewer, machineID int64, items []ArchTranslation, opID string) (ArchTranslated, error) {
	if v.guest() {
		return ArchTranslated{}, ErrForbidden
	}
	if s.arch == nil {
		return ArchTranslated{}, errArchNoKey
	}
	if len(items) == 0 || len(items) > ArchTranslateBatchMax {
		return ArchTranslated{}, invalid("send 1 to %d items", ArchTranslateBatchMax)
	}
	for i := range items {
		if err := items[i].check(); err != nil {
			return ArchTranslated{}, fmt.Errorf("item %d: %w", i+1, err)
		}
	}
	type req struct {
		MachineID int64
		Items     []ArchTranslation
	}
	return archMachineWrite(ctx, s, v, machineID, opID, "arch_items_translate", req{machineID, items}, func(tx pgx.Tx) (ArchTranslated, error) {
		var out ArchTranslated
		for _, in := range items {
			aad := archAAD(v.UserID, in.Key)
			var sealed []byte
			err := tx.QueryRow(ctx, `SELECT title_sealed FROM kb.arch_items
				WHERE owner_id = $1 AND item_key = $2 AND original_title_sealed IS NULL FOR UPDATE`, v.UserID, in.Key).Scan(&sealed)
			if errors.Is(err, pgx.ErrNoRows) {
				out.Skipped++
				continue
			}
			if err != nil {
				return out, fmt.Errorf("kb: translate architecture news: %w", err)
			}
			own := []byte(in.OriginalTitle)
			if in.OriginalTitle == "" {
				kept, err := s.arch.title.Open(sealed, aad)
				if err != nil {
					// The article's own title no longer opens and none was sent: nothing to keep beside the Vietnamese.
					out.Skipped++
					continue
				}
				own = kept
			}
			if _, err := tx.Exec(ctx, `UPDATE kb.arch_items SET title_sealed = $3, summary_sealed = $4, original_title_sealed = $5
				WHERE owner_id = $1 AND item_key = $2`, v.UserID, in.Key,
				s.arch.title.Seal([]byte(in.Title), aad), s.arch.summary.Seal([]byte(in.Summary), aad), s.arch.original.Seal(own, aad)); err != nil {
				return out, fmt.Errorf("kb: translate architecture news: %w", err)
			}
			out.Translated++
		}
		return out, nil
	})
}
