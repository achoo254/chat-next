package botadmin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/profile"
	"app.local/server/internal/store"
	"github.com/jackc/pgx/v5"
)

// SystemBot describes one of the tenant's system bots (the assistant). EnsureSystemBot applies it at every start, so a brand rename
// or new copy reaches the bot without a migration.
type SystemBot struct {
	// Role tells the system bots of a tenant apart (one bot per role), as
	// RoleAssistant.
	Role        string
	Username    string
	Name        string
	Description string
	About       string
	Commands    []CommandSet
}

// Roles of the system bots.
const (
	// RoleAssistant is the tenant's assistant (package assistant).
	RoleAssistant = "assistant"
)

// SystemRoles are the roles of the system bots the server runs. A live
// system bot of any other role was retired with its feature and is deleted
// at the next start (RetireSystemBots).
var SystemRoles = []string{RoleAssistant}

// systemRole is the shape of a role: short lowercase words.
var systemRole = regexp.MustCompile(`^[a-z][a-z_]{1,31}$`)

// ErrSystemUsernameTaken: another account already holds the system bot's
// username, so the bot cannot be created in this tenant.
var ErrSystemUsernameTaken = errors.New("botadmin: the system bot's username belongs to another account")

// EnsureSystemBot creates the tenant's system bot of spec.Role on the first
// call and brings its profile up to date on later ones; it returns the bot.
// A system bot is verified, in the internal tier, has no token (only the api
// process drives it), owns itself (no user's bot limit or Developer
// Console sees it) and cannot be added to groups. Concurrent starts of the same role
// are serialized by a transaction advisory lock.
func (s *Service) EnsureSystemBot(ctx context.Context, spec SystemBot) (*Bot, error) {
	if !systemRole.MatchString(spec.Role) {
		return nil, fmt.Errorf("botadmin: system bot role %q", spec.Role)
	}
	username := profile.NormalizeUsername(spec.Username)
	if !botUsername.MatchString(username) {
		return nil, fmt.Errorf("botadmin: assistant username %q is not a bot username", spec.Username)
	}
	name, err := profile.CleanName(spec.Name)
	if err != nil {
		return nil, fmt.Errorf("botadmin: assistant name: %w", err)
	}
	description, err := cleanText(spec.Description, descriptionMax, "description")
	if err != nil {
		return nil, err
	}
	about, err := cleanText(spec.About, aboutMax, "about")
	if err != nil {
		return nil, err
	}
	sets := make([]CommandSet, 0, len(spec.Commands))
	for _, set := range spec.Commands {
		if !validScope(set.Scope) {
			return nil, fmt.Errorf("botadmin: assistant command scope %q", set.Scope)
		}
		clean, err := checkCommands(set.Commands)
		if err != nil {
			return nil, err
		}
		sets = append(sets, CommandSet{Scope: set.Scope, Commands: clean})
	}
	commands, err := json.Marshal(sets)
	if err != nil {
		return nil, fmt.Errorf("botadmin: encode commands: %w", err)
	}
	var bot *Bot
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('system-bot:' || $1 || ':' || $2, 0))`,
			s.tenantID, spec.Role); err != nil {
			return fmt.Errorf("botadmin: lock assistant: %w", err)
		}
		var id int64
		err := tx.QueryRow(ctx, `SELECT user_id FROM bots WHERE tenant_id = $1 AND is_system AND system_role = $2`,
			s.tenantID, spec.Role).Scan(&id)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			if id, err = s.createSystemBot(ctx, tx, spec.Role, username, name); err != nil {
				return err
			}
		case err != nil:
			return fmt.Errorf("botadmin: find assistant: %w", err)
		default:
			if _, err := tx.Exec(ctx, `UPDATE users SET name = $2, updated_at = now() WHERE id = $1 AND name <> $2`, id, name); err != nil {
				return fmt.Errorf("botadmin: rename assistant: %w", err)
			}
		}
		if _, err := tx.Exec(ctx, `
			UPDATE bots SET description = $2, about = $3, commands = $4, verified = true, internal = true, privacy = true,
				deleted_at = NULL, updated_at = now()
			WHERE user_id = $1`, id, description, about, commands); err != nil {
			return fmt.Errorf("botadmin: update assistant: %w", err)
		}
		bot, err = scanBot(tx.QueryRow(ctx, `SELECT `+botColumns+` FROM `+botFrom+` WHERE b.user_id = $1`, id))
		if err != nil {
			return fmt.Errorf("botadmin: load assistant: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return bot, nil
}

// createSystemBot inserts the user, bot and privacy rows of the system bot
// of role.
func (s *Service) createSystemBot(ctx context.Context, tx pgx.Tx, role, username, name string) (int64, error) {
	id, err := store.NextUserID(ctx, tx)
	if err != nil {
		return 0, err
	}
	tag, err := tx.Exec(ctx, `
		INSERT INTO users (id, tenant_id, idp_sub, username, name, is_bot) VALUES ($1, $2, NULL, $3, $4, true)
		ON CONFLICT DO NOTHING`, id, s.tenantID, username, name)
	if err != nil {
		return 0, fmt.Errorf("botadmin: insert assistant user: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return 0, ErrSystemUsernameTaken
	}
	if _, err := tx.Exec(ctx, `INSERT INTO bots (user_id, tenant_id, owner_id, is_system, system_role) VALUES ($1, $2, $1, true, $3)`,
		id, s.tenantID, role); err != nil {
		return 0, fmt.Errorf("botadmin: insert assistant: %w", err)
	}
	// Anyone may write to it; nobody adds it to groups; last seen hidden.
	everyone := int16(appv1.PrivacyAudience_PRIVACY_AUDIENCE_EVERYONE)
	nobody := int16(appv1.PrivacyAudience_PRIVACY_AUDIENCE_NOBODY)
	if _, err := tx.Exec(ctx, `
		INSERT INTO privacy_settings (user_id, add_to_groups, send_messages, last_seen) VALUES ($1, $2, $3, $2)`,
		id, nobody, everyone); err != nil {
		return 0, fmt.Errorf("botadmin: assistant privacy: %w", err)
	}
	s.logger.Info("system bot created", "role", role, "bot_id", id, "username", username)
	return id, nil
}

// LiveRetiredSystemBots lists the tenant's live system bots whose role is not
// in SystemRoles, the oldest first.
func (s *Service) LiveRetiredSystemBots(ctx context.Context) ([]int64, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT user_id FROM bots WHERE tenant_id = $1 AND is_system AND deleted_at IS NULL AND NOT (system_role = ANY($2::text[]))
		ORDER BY user_id`, s.tenantID, SystemRoles)
	if err != nil {
		return nil, fmt.Errorf("botadmin: retired system bots: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("botadmin: retired system bots: %w", err)
	}
	return ids, nil
}

// DeleteSystemBot deletes a live system bot whose role is not in
// SystemRoles, as DeleteBot deletes a user's bot: no token, no pending
// updates or button presses, its username released and its profile hidden;
// its user row stays. It keeps its role, so nothing makes it again. A bot
// deleted already, or of a role the server runs, is left as it is.
func (s *Service) DeleteSystemBot(ctx context.Context, botID int64) error {
	deleted := false
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var id int64
		err := tx.QueryRow(ctx, `
			SELECT user_id FROM bots WHERE user_id = $1 AND tenant_id = $2 AND is_system AND deleted_at IS NULL
				AND NOT (system_role = ANY($3::text[]))
			FOR UPDATE`, botID, s.tenantID, SystemRoles).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("botadmin: load retired system bot: %w", err)
		}
		deleted = true
		return s.deleteBot(ctx, tx, id)
	})
	if err != nil {
		return err
	}
	if deleted {
		s.logger.Info("retired system bot deleted", "bot_id", botID)
	}
	return nil
}
