package replyassist

import (
	"context"
	"fmt"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/namemarks"
	"app.local/server/internal/peoplenames"
	"github.com/jackc/pgx/v5"
)

// laterDue is how much later a text already there must be due to be another
// item. A run reads due dates without their time and may read the message
// of an item put off since: a smaller change, or an earlier one, says
// nothing.
const laterDue = 24 * time.Hour

// knownItem is an item a found one may repeat.
type knownItem struct {
	text string
	naming
	due int64
}

// repeats reports whether the same text due at due is the item due at known
// (Unix seconds, 0 without one).
func repeats(known, due int64) bool {
	return known == 0 || due == 0 || due-known < int64(laterDue/time.Second)
}

// foundItems adds the items of one analysis.
type foundItems struct {
	s          *Service
	q          querier
	owner      int64
	chat       chatInfo
	analysisID int64
	given      handed
	run        namemarks.Run
	names      *namemarks.Finder
}

// add adds an item an analysis found, for a Telegram person owner keeps a
// profile of who is in the chat, unless it is out of its bounds, repeats an
// item of theirs in the chat (a later run reads the same messages again), or
// they hold maxOpenPerProfile open items; added reports whether it was. The
// profile must still be the one the run was handed; a changed one will do.
func (a foundItems) add(ctx context.Context, f *appv1.FoundOpenItem) (added bool, err error) {
	read, ok := a.given.Profiles[f.GetUserId()]
	if !ok {
		return false, nil
	}
	var text string
	if a.given.Marks {
		text, ok = cleanMarked(a.run.Store(f.GetText()), maxItemText)
	} else {
		text, ok = cleanText(f.GetText(), maxItemText, true)
	}
	direction, okDir := directionNames[f.GetDirection()]
	if !ok || text == "" || !okDir || f.GetDueAt() < 0 || f.GetDueAt() > maxDueAt {
		return false, nil
	}
	repeated, err := a.repeated(ctx, f, text, direction)
	if err != nil || repeated {
		return false, err
	}
	n := naming{Marks: a.given.Marks}
	n.Refs = union(n.marked(text), found(a.names, text))
	tag, err := a.q.Exec(ctx, `
		INSERT INTO contact_open_items (owner_id, profile_user_id, chat_id, text, direction, due_at, source_analysis_id,
			name_marks, name_refs, visible_from_seq)
		SELECT $1::bigint, p.user_id, $3::bigint, $4::text, $5::text, $6::timestamptz, $7::bigint, $10::boolean, $11::bigint[], $12::bigint
		FROM contact_profiles p
		WHERE p.owner_id = $1 AND p.user_id = $2 AND p.app = 'telegram' AND p.incarnation = $9
			AND EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id = $3 AND m.user_id = $2 AND m.left_at IS NULL)
			AND (SELECT count(*) FROM contact_open_items o WHERE o.owner_id = $1 AND o.profile_user_id = $2 AND o.status = 'open') < $8`,
		a.owner, f.GetUserId(), a.chat.ID, text, direction, timeOrNil(f.GetDueAt()), a.analysisID, maxOpenPerProfile, read.Incarnation,
		n.Marks, n.Refs, a.chat.VisibleFrom)
	if err != nil {
		return false, fmt.Errorf("replyassist: add open item: %w", err)
	}
	return tag.RowsAffected() > 0, nil
}

// repeated reports whether text repeats an item the run was handed, also
// when someone in it was renamed since, or an item of the person in the chat
// that is open or changed in the last 30 days. Unless it is due later (see
// repeats), the one there stays as it is, closed or not.
func (a foundItems) repeated(ctx context.Context, f *appv1.FoundOpenItem, text, direction string) (bool, error) {
	hash := textHash(text)
	for _, it := range a.given.Items {
		if it.User == f.GetUserId() && it.Chat == a.chat.ID && it.Direction == direction && it.Hash == hash && repeats(it.Due, f.GetDueAt()) {
			return true, nil
		}
	}
	rows, err := a.q.Query(ctx, `
		SELECT text, name_marks, due_at FROM contact_open_items
		WHERE owner_id = $1 AND profile_user_id = $2 AND chat_id = $3
			AND (status = 'open' OR updated_at > now() - interval '30 days')`, a.owner, f.GetUserId(), a.chat.ID)
	if err != nil {
		return false, fmt.Errorf("replyassist: known items: %w", err)
	}
	known, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (knownItem, error) {
		var k knownItem
		var due *time.Time
		err := row.Scan(&k.text, &k.Marks, &due)
		k.due = unixOrZero(due)
		return k, err
	})
	if err != nil {
		return false, fmt.Errorf("replyassist: known items: %w", err)
	}
	// One of the two marks its people and the other does not: compared as
	// they are shown.
	var mixed []knownItem
	var people []int64
	found := naming{Marks: a.given.Marks}
	for _, k := range known {
		switch {
		case !repeats(k.due, f.GetDueAt()):
		case k.Marks == found.Marks:
			if k.text == text {
				return true, nil
			}
		default:
			mixed = append(mixed, k)
			people = append(people, k.marked(k.text)...)
		}
	}
	if len(mixed) == 0 {
		return false, nil
	}
	names, err := peoplenames.Load(ctx, a.q, a.s.tenantID, a.owner, append(people, found.marked(text)...))
	if err != nil {
		return false, err
	}
	for _, k := range mixed {
		if k.show(k.text, names) != found.show(text, names) {
			continue
		}
		// Plain text does not tell two people of one name apart.
		shared, err := a.s.sharedName(ctx, a.q, a.owner, names, append(k.marked(k.text), found.marked(text)...))
		if err != nil || !shared {
			return !shared, err
		}
	}
	return false, nil
}

// sharedName reports whether one of ids is called what another person owner
// keeps a profile of, or of one of owner's bridge accounts, is called too.
func (s *Service) sharedName(ctx context.Context, q querier, owner int64, names peoplenames.Names, ids []int64) (bool, error) {
	for _, id := range ids {
		var shared bool
		if err := q.QueryRow(ctx, `
			SELECT EXISTS (
				SELECT 1 FROM (
					SELECT user_id FROM contact_profiles WHERE owner_id = $1
					UNION SELECT x.user_id FROM external_users x JOIN external_accounts a ON a.id = x.account_id WHERE a.owner_id = $1
				) o
				JOIN users u ON u.id = o.user_id AND u.deleted_at IS NULL
				LEFT JOIN contact_profiles p ON p.owner_id = $1 AND p.user_id = u.id
				WHERE u.id <> $2 AND btrim(regexp_replace(coalesce(nullif(p.display_name, ''), u.name), '\s+', ' ', 'g')) = $3)`,
			owner, id, names.Of(id)).Scan(&shared); err != nil {
			return false, fmt.Errorf("replyassist: shared name: %w", err)
		}
		if shared {
			return true, nil
		}
	}
	return false, nil
}
