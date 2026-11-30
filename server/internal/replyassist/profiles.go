package replyassist

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"github.com/jackc/pgx/v5"
)

// MaxProfiles bounds the profiles of one owner.
const MaxProfiles = 500

const profileColumns = `p.user_id, p.app, p.display_name, p.address_form, p.role, p.department, p.projects, p.notes,
	p.ai_summary, p.ai_topics, p.ai_updated_at, p.created_at, p.updated_at, p.revision, p.incarnation,
	(SELECT count(*) FROM contact_open_items o WHERE o.owner_id = p.owner_id AND o.profile_user_id = p.user_id AND o.status = 'open')`

// storedProfile is a profile with what never leaves the server.
type storedProfile struct {
	*appv1.ContactProfile
	// incarnation tells a profile from one removed and added again.
	incarnation int64
}

func scanStored(row pgx.CollectableRow) (storedProfile, error) {
	var p appv1.ContactProfile
	var revision, incarnation int64
	var app, role string
	var aiAt *time.Time
	var created, updated time.Time
	if err := row.Scan(&p.UserId, &app, &p.DisplayName, &p.AddressForm, &role, &p.Department, &p.Projects, &p.Notes,
		&p.AiSummary, &p.AiTopics, &aiAt, &created, &updated, &revision, &incarnation, &p.OpenItemCount); err != nil {
		return storedProfile{}, err
	}
	p.App, p.Role = reverse(appNames, app), reverse(roleNames, role)
	p.AiUpdatedAt, p.CreatedAt, p.UpdatedAt = unixOrZero(aiAt), created.Unix(), updated.Unix()
	p.Revision = &revision
	return storedProfile{ContactProfile: &p, incarnation: incarnation}, nil
}

func scanProfile(row pgx.CollectableRow) (*appv1.ContactProfile, error) {
	p, err := scanStored(row)
	return p.ContactProfile, err
}

func scanProfiles(rows pgx.Rows) ([]*appv1.ContactProfile, error) {
	return pgx.CollectRows(rows, scanProfile)
}

// ListContactProfiles lists owner's profiles of app (UNSPECIFIED: both),
// newest change first.
func (s *Service) ListContactProfiles(ctx context.Context, owner int64, app appv1.ContactApp) ([]*appv1.ContactProfile, error) {
	name := appNames[app]
	rows, err := s.pool.Query(ctx, `
		SELECT `+profileColumns+` FROM contact_profiles p
		WHERE p.owner_id = $1 AND ($2 = '' OR p.app = $2) ORDER BY p.updated_at DESC, p.user_id LIMIT $3`,
		owner, name, MaxProfiles)
	if err != nil {
		return nil, fmt.Errorf("replyassist: list profiles: %w", err)
	}
	out, err := scanProfiles(rows)
	if err != nil {
		return nil, fmt.Errorf("replyassist: list profiles: %w", err)
	}
	return out, nil
}

// contactApp is the app of a person of one of owner's Telegram or Zalo
// bridge accounts; ErrContactNotFound for anyone else.
func contactApp(ctx context.Context, q querier, owner, userID int64) (string, error) {
	var app string
	err := q.QueryRow(ctx, `
		SELECT a.source FROM external_users eu JOIN external_accounts a ON a.id = eu.account_id
		JOIN users u ON u.id = eu.user_id AND u.deleted_at IS NULL
		WHERE eu.user_id = $2 AND a.owner_id = $1 AND a.source IN ('telegram', 'zalo')`, owner, userID).Scan(&app)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrContactNotFound
	}
	if err != nil {
		return "", fmt.Errorf("replyassist: contact app: %w", err)
	}
	return app, nil
}

// UpsertContactProfile adds or changes owner's profile of a person;
// ErrProfileChanged when the request names another revision than the
// stored one (0: there should be none).
func (s *Service) UpsertContactProfile(ctx context.Context, owner int64, m *appv1.UpsertContactProfileRequest) (*appv1.ContactProfile, error) {
	in, err := cleanProfile(m)
	if err != nil {
		return nil, err
	}
	var out *appv1.ContactProfile
	err = s.inTx(ctx, owner, func(tx pgx.Tx) error {
		app, err := contactApp(ctx, tx, owner, m.GetUserId())
		if err != nil {
			return err
		}
		if app != "telegram" && (in.setSummary && in.summary != "" || in.setTopics && len(in.topics) > 0) {
			return invalid("ai_summary and ai_topics are kept for Telegram people only")
		}
		var revision int64
		err = tx.QueryRow(ctx, `SELECT revision FROM contact_profiles WHERE owner_id = $1 AND user_id = $2 FOR UPDATE`,
			owner, m.GetUserId()).Scan(&revision)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("replyassist: lock profile: %w", err)
		}
		if m.ExpectedRevision != nil && m.GetExpectedRevision() != revision {
			return ErrProfileChanged
		}
		if revision == 0 {
			var count int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM contact_profiles WHERE owner_id = $1`, owner).Scan(&count); err != nil {
				return fmt.Errorf("replyassist: count profiles: %w", err)
			}
			if count >= MaxProfiles {
				return ErrTooManyProfiles
			}
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO contact_profiles (owner_id, user_id, app, display_name, address_form, role, department, projects, notes,
				ai_summary, ai_topics)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10, ''), coalesce($11, '{}'::text[]))
			ON CONFLICT (owner_id, user_id) DO UPDATE SET app = excluded.app, display_name = excluded.display_name,
				address_form = excluded.address_form, role = excluded.role, department = excluded.department,
				projects = excluded.projects, notes = excluded.notes,
				ai_summary = coalesce($10, contact_profiles.ai_summary), ai_topics = coalesce($11, contact_profiles.ai_topics),
				-- Emptied AI fields come from no chat any more.
				ai_source_chats = CASE WHEN coalesce($10, contact_profiles.ai_summary) = ''
					AND cardinality(coalesce($11, contact_profiles.ai_topics)) = 0 THEN '{}' ELSE contact_profiles.ai_source_chats END,
				ai_withheld = contact_profiles.ai_withheld AND (coalesce($10, contact_profiles.ai_summary) <> ''
					OR cardinality(coalesce($11, contact_profiles.ai_topics)) > 0),
				updated_at = now()`,
			owner, m.GetUserId(), app, in.displayName, in.addressForm, in.role, in.department, in.projects, in.notes,
			in.summaryArg(), in.topicsArg()); err != nil {
			return fmt.Errorf("replyassist: upsert profile: %w", err)
		}
		rows, err := tx.Query(ctx, `SELECT `+profileColumns+` FROM contact_profiles p WHERE p.owner_id = $1 AND p.user_id = $2`,
			owner, m.GetUserId())
		if err != nil {
			return fmt.Errorf("replyassist: read profile: %w", err)
		}
		if out, err = pgx.CollectExactlyOneRow(rows, scanProfile); err != nil {
			return fmt.Errorf("replyassist: read profile: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.profileChanged(ctx, owner, out.GetUserId())
	return out, nil
}

// DeleteContactProfile removes owner's profile of userID with its open
// items; nothing when there is none. It does not take the owner's lock: it
// may wait for an item whose reminder is being sent, and everything else of
// the owner would wait with it. A result being stored locks the profile.
func (s *Service) DeleteContactProfile(ctx context.Context, owner, userID int64) error {
	removed := false
	err := s.retryDeadlock(ctx, func(tx pgx.Tx) error {
		removed = false
		for _, sql := range []string{
			`SELECT 1 FROM contact_profiles WHERE owner_id = $1 AND user_id = $2 FOR UPDATE`,
			`SELECT 1 FROM contact_open_items WHERE owner_id = $1 AND profile_user_id = $2 ORDER BY id FOR UPDATE`,
		} {
			if _, err := tx.Exec(ctx, sql, owner, userID); err != nil {
				return fmt.Errorf("replyassist: lock profile: %w", err)
			}
		}
		tag, err := tx.Exec(ctx, `DELETE FROM contact_profiles WHERE owner_id = $1 AND user_id = $2`, owner, userID)
		if err != nil {
			return fmt.Errorf("replyassist: delete profile: %w", err)
		}
		removed = tag.RowsAffected() > 0
		return nil
	})
	if err != nil {
		return err
	}
	if removed {
		s.profileChanged(ctx, owner, userID)
	}
	return nil
}

// sourceHidden: owner hides from AI a chat that wrote the AI fields of
// profile p, or hid it when it was deleted.
const sourceHidden = `(p.ai_withheld OR EXISTS (SELECT 1 FROM chat_members h
	WHERE h.user_id = p.owner_id AND h.chat_id = ANY(p.ai_source_chats) AND h.hidden_from_ai))`

// chatProfilesForAI is chatProfiles as a run may read it: no AI fields
// with a source chat the owner hides from AI, and no open items of a chat
// they hide or left. The owner still sees both (chatProfiles). versions is
// what the run was handed of each profile.
func chatProfilesForAI(ctx context.Context, q querier, owner, chatID int64) (
	profiles []*appv1.ContactProfile, items []*appv1.OpenItem, versions map[int64]profileVersion, err error) {
	stored, items, err := loadChatProfiles(ctx, q, owner, chatID, ` AND EXISTS (SELECT 1 FROM chat_members v
		WHERE v.chat_id = o.chat_id AND v.user_id = o.owner_id AND v.left_at IS NULL AND NOT v.hidden_from_ai)`)
	if err != nil {
		return nil, nil, nil, err
	}
	// After the profiles: a source hidden since they were read counts.
	rows, err := q.Query(ctx, `SELECT p.user_id FROM contact_profiles p WHERE p.owner_id = $1 AND `+sourceHidden, owner)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("replyassist: hidden profile sources: %w", err)
	}
	withheld, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, nil, nil, fmt.Errorf("replyassist: hidden profile sources: %w", err)
	}
	versions = make(map[int64]profileVersion, len(stored))
	for _, p := range stored {
		hidden := slices.Contains(withheld, p.GetUserId())
		if hidden {
			p.AiSummary, p.AiTopics, p.AiUpdatedAt = "", nil, 0
		}
		versions[p.GetUserId()] = profileVersion{Revision: p.GetRevision(), Incarnation: p.incarnation, MayUpdate: !hidden}
	}
	return contactProfiles(stored), items, versions, nil
}

// contactProfiles is the wire's part of stored.
func contactProfiles(stored []storedProfile) []*appv1.ContactProfile {
	out := make([]*appv1.ContactProfile, len(stored))
	for i, p := range stored {
		out[i] = p.ContactProfile
	}
	return out
}

// chatProfiles lists owner's profiles of the chat's active members (at
// most 50) and their open items (at most 50, oldest due first).
func chatProfiles(ctx context.Context, q querier, owner, chatID int64) ([]*appv1.ContactProfile, []*appv1.OpenItem, error) {
	stored, items, err := loadChatProfiles(ctx, q, owner, chatID, "")
	return contactProfiles(stored), items, err
}

// loadChatProfiles is chatProfiles with itemFilter added to the condition
// on the open items (alias o).
func loadChatProfiles(ctx context.Context, q querier, owner, chatID int64, itemFilter string) ([]storedProfile, []*appv1.OpenItem, error) {
	rows, err := q.Query(ctx, `
		SELECT `+profileColumns+` FROM contact_profiles p
		JOIN chat_members m ON m.chat_id = $2 AND m.user_id = p.user_id AND m.left_at IS NULL
		WHERE p.owner_id = $1 ORDER BY p.user_id LIMIT 50`, owner, chatID)
	if err != nil {
		return nil, nil, fmt.Errorf("replyassist: chat profiles: %w", err)
	}
	profiles, err := pgx.CollectRows(rows, scanStored)
	if err != nil {
		return nil, nil, fmt.Errorf("replyassist: chat profiles: %w", err)
	}
	ids := make([]int64, len(profiles))
	for i, p := range profiles {
		ids[i] = p.GetUserId()
	}
	items, err := listItems(ctx, q, `o.owner_id = $1 AND o.profile_user_id = ANY($2) AND o.status = 'open'`+itemFilter, 50, owner, ids)
	if err != nil {
		return nil, nil, err
	}
	return profiles, items, nil
}
