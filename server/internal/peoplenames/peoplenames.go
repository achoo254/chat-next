// Package peoplenames reads the names that stand in for the marks of a
// stored text (package namemarks), for the one user who reads it. It is the
// only place that decides them: the app, the reminders, what an AI is handed
// and the data export show the same name.
package peoplenames

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"app.local/server/internal/chat"
	"app.local/server/internal/namemarks"
	"github.com/jackc/pgx/v5"
)

// Querier is a pool or a transaction.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Names are the names of people as one owner reads them.
type Names map[int64]string

// Of is the name of id: never empty, at most namemarks.NameMax characters.
func (n Names) Of(id int64) string {
	if name, ok := n[id]; ok {
		return name
	}
	return namemarks.Unknown
}

// Load reads the names of ids for owner, in one statement, so a response
// that loads all of its names at once never mixes an old and a new one. A
// person is called what owner's contact profile says, else by the name of
// their account. Anyone who has no profile of owner's, is not of one of
// owner's bridge accounts and is not related to owner (chat.RelatedUsers)
// is unknown: an id must never reveal a name. A removed person is called
// so without any of that, as removing a bridge account removes what related
// them to owner.
func Load(ctx context.Context, q Querier, tenantID string, owner int64, ids []int64) (Names, error) {
	out := Names{}
	ids = slices.Compact(slices.Sorted(slices.Values(ids)))
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := q.Query(ctx, `
		SELECT u.id, u.deleted_at IS NOT NULL, coalesce(nullif(p.display_name, ''), u.name)
		FROM users u
		LEFT JOIN contact_profiles p ON p.owner_id = $1 AND p.user_id = u.id
		WHERE u.id = ANY($2) AND u.tenant_id = $3 AND (u.deleted_at IS NOT NULL OR p.user_id IS NOT NULL
			OR EXISTS (SELECT 1 FROM external_users x JOIN external_accounts a ON a.id = x.account_id
				WHERE x.user_id = u.id AND a.owner_id = $1)
			OR u.id IN (`+chat.RelatedUsers+`))`, owner, ids, tenantID)
	if err != nil {
		return nil, fmt.Errorf("peoplenames: load: %w", err)
	}
	var id int64
	var deleted bool
	var name string
	if _, err := pgx.ForEachRow(rows, []any{&id, &deleted, &name}, func() error {
		name = clip(name)
		switch {
		case deleted:
			out[id] = namemarks.Deleted
		case name != "":
			out[id] = name
		}
		return nil
	}); err != nil {
		return nil, fmt.Errorf("peoplenames: load: %w", err)
	}
	if slices.Contains(ids, owner) {
		out[owner] = namemarks.Owner
	}
	return out, nil
}

// clip makes name one line of at most namemarks.NameMax characters.
func clip(name string) string {
	runes := []rune(namemarks.Normal(name, false))
	return strings.TrimSpace(string(runes[:min(len(runes), namemarks.NameMax)]))
}
