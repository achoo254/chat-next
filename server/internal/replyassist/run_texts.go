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

const (
	// maxItemsRead bounds the items read before those AI may not read are
	// left out, so that they do not take the place of others.
	maxItemsRead = 1000
	// maxClosedItems bounds the closed items of a run.
	maxClosedItems = 30
	// windowMessages are the newest messages a machine reads.
	windowMessages = 60
	// evidenceSeqs is how far back in a chat a message of a person counts
	// for telling AI of them, so no chat's whole history is read.
	evidenceSeqs = 2000
	// maxNamesakes bounds the members whose names a mention is compared
	// with; in a larger chat no one outside it is added.
	maxNamesakes = 2000
)

// itemForAI is the rule of the items a run reads (alias o): of a chat the
// owner is in and did not hide, whose history they did not clear since the
// item was found.
const itemForAI = ` AND EXISTS (SELECT 1 FROM chat_members v WHERE v.chat_id = o.chat_id AND v.user_id = o.owner_id
	AND v.left_at IS NULL AND v.banned_at IS NULL AND NOT v.hidden_from_ai
	AND v.visible_from_seq <= coalesce(o.visible_from_seq, 0))`

// runTexts is what a run is handed that names people.
type runTexts struct {
	profiles []storedProfile
	// items are open, closed were closed in the last 30 days.
	items, closed []storedItem
	people        []*appv1.AnalysisPerson
	handed        handed
}

// textsForAI reads what a run of c may read of the chat's profiles and
// their items: no AI fields, and no item, that comes from a chat the owner
// hides from AI or names someone AI may not be told of. known: the machine
// knows name marks; it is also handed whom it may name, and closed items.
func (s *Service) textsForAI(ctx context.Context, q querier, owner int64, c chatInfo, known bool) (runTexts, error) {
	var t runTexts
	var err error
	if t.profiles, err = chatProfiles(ctx, q, owner, c.ID); err != nil {
		return t, err
	}
	ids := userIDs(t.profiles)
	if t.items, err = listItems(ctx, q, `o.owner_id = $1 AND o.profile_user_id = ANY($2) AND o.status = 'open'`+itemForAI,
		byDue, maxItemsRead, owner, ids); err != nil {
		return t, err
	}
	if known {
		if t.closed, err = listItems(ctx, q, `o.owner_id = $1 AND o.profile_user_id = ANY($2) AND o.status <> 'open'
			AND o.closed_at > now() - interval '30 days'`+itemForAI, byClosed, maxItemsRead, owner, ids); err != nil {
			return t, err
		}
	}
	access, err := s.accessForAI(ctx, q, owner, c.ID, t.profiles, slices.Concat(t.items, t.closed))
	if err != nil {
		return t, err
	}
	t.items, t.closed = access.items(t.items, maxItemsShown), access.items(t.closed, maxClosedItems)

	h := &t.handed
	h.Profiles = make(map[int64]profileVersion, len(t.profiles))
	h.People = slices.Clone(ids)
	for i, p := range t.profiles {
		withheld := access.withheld[p.GetUserId()]
		if withheld || !p.hasAIText() {
			p.naming = naming{}
			t.profiles[i] = p
		}
		if withheld {
			p.AiSummary, p.AiTopics, p.AiUpdatedAt = "", nil, 0
		}
		h.Profiles[p.GetUserId()] = profileVersion{Revision: p.GetRevision(), Incarnation: p.incarnation, MayUpdate: !withheld}
		h.People = append(h.People, p.marked(p.GetAiSummary())...)
		h.Refs = append(h.Refs, p.Refs...)
	}
	items := slices.Concat(t.items, t.closed)
	for _, it := range items {
		h.People = append(h.People, it.marked(it.GetText())...)
		h.Refs = append(h.Refs, it.Refs...)
	}
	// Decided once each: asked again, a chat hidden since could leave a
	// marked text without the name of its person.
	allowed := access.nameable
	var inChat map[int64]bool
	if known {
		var chosen []int64
		if chosen, inChat, err = s.chosenPeople(ctx, q, owner, c, h.People); err != nil {
			return t, err
		}
		for _, id := range chosen {
			allowed[id] = true
		}
		h.People = append(h.People, chosen...)
	}
	h.People = slices.DeleteFunc(union(h.People), func(id int64) bool { return id == owner })
	names, err := peoplenames.Load(ctx, q, s.tenantID, owner, h.People)
	if err != nil {
		return t, err
	}
	if known {
		// Never an id without its name.
		for _, id := range h.People {
			if name, ok := names[id]; ok && allowed[id] {
				t.people = append(t.people, &appv1.AnalysisPerson{UserId: id, Name: name, InChat: inChat[id]})
			}
		}
	}
	if known && s.nameMarks {
		h.Marks, h.Key = true, namemarks.NewKey()
		h.People = h.People[:0]
		for _, p := range t.people {
			h.People = append(h.People, p.GetUserId())
		}
	}
	run := h.run(owner)
	write := func(n naming, text string) string {
		if h.Marks && n.Marks {
			return namemarks.Keyed(text, h.Key)
		}
		return n.show(text, names)
	}
	for _, p := range t.profiles {
		p.AiSummary = write(p.naming, p.GetAiSummary())
	}
	for _, it := range items {
		it.Text = write(it.naming, it.GetText())
		stored := it.GetText()
		if h.Marks {
			stored = run.Store(stored)
		}
		h.Items = append(h.Items, sentItem{ID: it.GetId(), User: it.GetProfileUserId(), Chat: it.GetChatId(),
			Direction: directionNames[it.GetDirection()], Due: it.GetDueAt(), Hash: textHash(stored)})
	}
	return t, nil
}

// chosenPeople chooses whom a run of c may name besides people (its
// profiles, and the marked people of the texts it may read), and reports who
// of all of them is in the chat. Everyone chosen may be told of
// (nameableForAI); who is not in the chat now, a sender who left included,
// must also be in an open chat with the owner where the owner still sees a
// message of theirs.
func (s *Service) chosenPeople(ctx context.Context, q querier, owner int64, c chatInfo, people []int64) ([]int64, map[int64]bool, error) {
	// As GetHistory pages: what the owner sees, removed and service messages
	// counted.
	rows, err := q.Query(ctx, `
		SELECT msg.from_id, CASE WHEN msg.deleted_at IS NULL THEN msg.text ELSE '' END, msg.deleted_at IS NOT NULL FROM messages msg
		WHERE msg.chat_id = $1 AND msg.seq >= $2 AND msg.seq <= $3 AND NOT EXISTS (
			SELECT 1 FROM user_hidden_messages h WHERE h.user_id = $4 AND h.chat_id = msg.chat_id AND h.seq = msg.seq)
		ORDER BY msg.seq DESC LIMIT $5`, c.ID, c.VisibleFrom, c.LastSeq, owner, windowMessages)
	if err != nil {
		return nil, nil, fmt.Errorf("replyassist: recent messages: %w", err)
	}
	var senders []int64
	var texts []string
	var from int64
	var text string
	var deleted bool
	if _, err := pgx.ForEachRow(rows, []any{&from, &text, &deleted}, func() error {
		if !deleted {
			senders, texts = append(senders, from), append(texts, text)
		}
		return nil
	}); err != nil {
		return nil, nil, fmt.Errorf("replyassist: recent messages: %w", err)
	}
	found, err := s.mentionedContacts(ctx, q, owner, c.ID, texts)
	if err != nil {
		return nil, nil, err
	}
	var outside []int64
	for id := range found {
		outside = append(outside, id)
	}
	senders = union(senders)
	members, err := idSet(ctx, q, "chat members", `
		SELECT user_id FROM chat_members WHERE chat_id = $1 AND user_id = ANY($2) AND left_at IS NULL AND banned_at IS NULL`,
		c.ID, union(people, senders, outside))
	if err != nil {
		return nil, nil, err
	}
	allowed, err := s.nameableForAI(ctx, q, owner, c.ID, union(senders, outside))
	if err != nil {
		return nil, nil, err
	}
	var check []int64
	for _, id := range union(senders, outside) {
		if allowed[id] && !members[id] {
			check = append(check, id)
		}
	}
	seen, err := idSet(ctx, q, "people seen", `
		WITH open_chats AS MATERIALIZED (`+openChats+`)
		SELECT DISTINCT y.user_id FROM open_chats o
		JOIN chat_members y ON y.chat_id = o.id AND y.user_id = ANY($3) AND y.left_at IS NULL AND y.banned_at IS NULL
		WHERE EXISTS (SELECT 1 FROM messages msg WHERE msg.chat_id = o.id AND msg.from_id = y.user_id AND msg.deleted_at IS NULL
			AND msg.seq > o.last_seq - $4::bigint AND msg.seq >= o.visible_from_seq
			AND NOT EXISTS (SELECT 1 FROM user_hidden_messages h WHERE h.user_id = $1 AND h.chat_id = msg.chat_id AND h.seq = msg.seq))`,
		owner, s.tenantID, check, evidenceSeqs)
	if err != nil {
		return nil, nil, err
	}
	var chosen []int64
	for _, id := range senders {
		if allowed[id] && (members[id] || seen[id]) {
			chosen = append(chosen, id)
		}
	}
	for id := range found {
		if !seen[id] {
			delete(found, id)
		}
	}
	return append(chosen, rankMentioned(found)...), members, nil
}

// mentionedContacts lists the owner's Telegram contacts outside the chat
// whom texts clearly name, with the texts (see mentioned).
func (s *Service) mentionedContacts(ctx context.Context, q querier, owner, chatID int64, texts []string) (map[int64][]int, error) {
	if !slices.ContainsFunc(texts, func(t string) bool { return t != "" }) {
		return nil, nil
	}
	rows, err := q.Query(ctx, `
		SELECT p.user_id, p.display_name, u.name, p.address_form,
			p.app = 'telegram' AND u.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM chat_members m
				WHERE m.chat_id = $2 AND m.user_id = p.user_id AND m.left_at IS NULL AND m.banned_at IS NULL)
		FROM contact_profiles p JOIN users u ON u.id = p.user_id WHERE p.owner_id = $1`, owner, chatID)
	if err != nil {
		return nil, fmt.Errorf("replyassist: contact names: %w", err)
	}
	var names, others []label
	var id int64
	var display, account, address string
	var outside bool
	if _, err := pgx.ForEachRow(rows, []any{&id, &display, &account, &address, &outside}, func() error {
		others = append(others, label{id, display}, label{id, account}, label{id, address})
		if !outside {
			return nil
		}
		if display == "" {
			display = account
		}
		for _, name := range callNames(display, address) {
			names = append(names, label{id, name})
		}
		return nil
	}); err != nil {
		return nil, fmt.Errorf("replyassist: contact names: %w", err)
	}
	// Most chats name no contact: their members are not read then.
	if len(mentioned(texts, names, others)) == 0 {
		return nil, nil
	}
	if rows, err = q.Query(ctx, `
		SELECT u.id, u.name FROM chat_members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = $1 LIMIT $2`,
		chatID, maxNamesakes+1); err != nil {
		return nil, fmt.Errorf("replyassist: member names: %w", err)
	}
	members, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (label, error) {
		var l label
		err := row.Scan(&l.id, &l.text)
		return l, err
	})
	if err != nil {
		return nil, fmt.Errorf("replyassist: member names: %w", err)
	}
	if len(members) > maxNamesakes {
		return nil, nil
	}
	return mentioned(texts, names, slices.Concat(others, members)), nil
}

// idSet runs a query of ids.
func idSet(ctx context.Context, q querier, what, sql string, args ...any) (map[int64]bool, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, fmt.Errorf("replyassist: %s: %w", what, err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("replyassist: %s: %w", what, err)
	}
	out := make(map[int64]bool, len(ids))
	for _, id := range ids {
		out[id] = true
	}
	return out, nil
}
