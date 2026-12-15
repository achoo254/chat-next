package kb

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// VoidRetentionDays is how long a schema set aside by a restore or a new
// import (kb_void_<unix seconds>) is kept for a rescue before it is dropped.
// It still holds personal data, so an account deletion clears the account
// from it too.
const VoidRetentionDays = 30

// voidSchema names a set-aside schema: kb_void_ and when it was set aside.
var voidSchema = regexp.MustCompile(`^kb_void_([0-9]{1,19})$`)

// voidName is the name of a schema set aside at t.
func voidName(t time.Time) string { return "kb_void_" + strconv.FormatInt(t.Unix(), 10) }

// AccountDeletion counts what DeleteAccount removed.
type AccountDeletion struct {
	Documents   int
	Files       int
	Collections int
	// VoidRows are rows of set-aside schemas.
	VoidRows int
}

func (a AccountDeletion) any() bool {
	return a.Documents+a.Files+a.Collections+a.VoidRows > 0
}

// DeleteAccount removes everything the account userID keeps in the knowledge
// base, once the chat has queued its deletion (users.deletion_requested_at
// or deleted_at set; any other account is ErrForbidden). In one transaction
// it first stops sharing (live links revoked, documents made private), then
// deletes the documents with their versions and links, the files (their
// objects queued and deleted after the commit, CollectObjects), the
// collections, the pins, reading positions, sources and operation ids of the
// account, and its rows in set-aside schemas (kb_void_*). The deletion is
// logged (EventDeleteAccount) when it removed anything, so a restored copy
// loses the data again. It runs in frozen, chat-read and chat, the hold
// included; in legacy, and while the privacy log is not applied, it is
// refused with ErrClosed and the daily sweep (PurgeExpired) does it later.
// Running it again is harmless.
func (s *Service) DeleteAccount(ctx context.Context, userID int64) (AccountDeletion, error) {
	var res AccountDeletion
	err := s.writeLogged(ctx, OpDeleteAccount, func(tx pgx.Tx, rec *recorder) error {
		var deleting bool
		err := tx.QueryRow(ctx, `SELECT deletion_requested_at IS NOT NULL OR deleted_at IS NOT NULL FROM public.users
			WHERE id = $1 AND tenant_id = $2 FOR SHARE`, userID, s.tenantID).Scan(&deleting)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && !deleting) {
			return ErrForbidden
		}
		if err != nil {
			return fmt.Errorf("kb: read account: %w", err)
		}
		res, err = deleteAccountData(ctx, tx, s.tenantID, userID)
		if err != nil {
			return err
		}
		if res.any() {
			rec.record(Event{Kind: EventDeleteAccount, User: userID, At: s.now().Unix()})
		}
		return nil
	})
	if err != nil {
		return AccountDeletion{}, err
	}
	// The deletion stands; objects left now go on a later run.
	_, _ = s.CollectObjects(ctx)
	return res, nil
}

// deleteAccountData deletes the knowledge base data of userID in the
// caller's transaction (DeleteAccount, and the replay of its event).
func deleteAccountData(ctx context.Context, tx pgx.Tx, tenantID string, userID int64) (AccountDeletion, error) {
	var res AccountDeletion
	// Sharing stops first, in the same transaction as the deletion.
	for _, q := range []string{
		`UPDATE kb.share_links l SET revoked_at = now() FROM kb.documents d
			WHERE l.document_id = d.id AND d.owner_id = $1 AND l.revoked_at IS NULL`,
		`UPDATE kb.documents SET is_public = false, indexable = false, hidden_from_ai = true WHERE owner_id = $1`,
	} {
		if _, err := tx.Exec(ctx, q, userID); err != nil {
			return res, fmt.Errorf("kb: delete account: %w", err)
		}
	}
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM kb.files WHERE owner_id = $1`, userID).Scan(&res.Files); err != nil {
		return res, fmt.Errorf("kb: delete account: %w", err)
	}
	rows, err := tx.Query(ctx, `SELECT id::text FROM kb.documents WHERE owner_id = $1 ORDER BY id`, userID)
	if err != nil {
		return res, fmt.Errorf("kb: delete account: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return res, fmt.Errorf("kb: delete account: %w", err)
	}
	if len(ids) > 0 {
		if err := deleteDocuments(ctx, tx, tenantID, ids); err != nil {
			return res, err
		}
	}
	res.Documents = len(ids)
	// The files of no document (their documents' files went with them).
	if _, err := trashFiles(ctx, tx, `owner_id = $2`, tenantID, userID); err != nil {
		return res, err
	}
	tag, err := tx.Exec(ctx, `DELETE FROM kb.collections WHERE owner_id = $1`, userID)
	if err != nil {
		return res, fmt.Errorf("kb: delete account: %w", err)
	}
	res.Collections = int(tag.RowsAffected())
	for _, q := range []string{
		`DELETE FROM kb.pins WHERE user_id = $1`,
		`DELETE FROM kb.reading_progress WHERE user_id = $1`,
		`DELETE FROM kb.chat_sources WHERE user_id = $1`,
		`DELETE FROM kb.chat_ai_snapshots WHERE user_id = $1`,
		`DELETE FROM kb.memory_undos WHERE user_id = $1`,
		`DELETE FROM kb.memory_settings WHERE user_id = $1`,
		`DELETE FROM kb.memory_sync_machines WHERE user_id = $1`,
		`DELETE FROM kb.memory_sync_lease WHERE user_id = $1`,
		`DELETE FROM kb.intel_items WHERE owner_id = $1`,
		`DELETE FROM kb.intel_sources WHERE owner_id = $1`,
		`DELETE FROM kb.intel_reader WHERE owner_id = $1`,
		`DELETE FROM kb.intel_sources_settled WHERE owner_id = $1`,
		`DELETE FROM kb.arch_items WHERE owner_id = $1`,
		`DELETE FROM kb.arch_sources WHERE owner_id = $1`,
		`DELETE FROM kb.arch_settings WHERE owner_id = $1`,
		`DELETE FROM kb.arch_joins WHERE owner_id = $1`,
		`DELETE FROM kb.arch_notes WHERE owner_id = $1`,
		`DELETE FROM kb.topic_art WHERE owner_id = $1`,
		`DELETE FROM kb.ai_rules WHERE owner_id = $1`,
		`DELETE FROM kb.ai_kit_versions WHERE owner_id = $1`,
		`DELETE FROM kb.ai_kit_plugins WHERE owner_id = $1`,
		`DELETE FROM kb.ai_kit_machines WHERE owner_id = $1`,
		`DELETE FROM kb.ai_kit_publish_lease WHERE owner_id = $1`,
		`DELETE FROM kb.operations WHERE user_id = $1`,
		`DELETE FROM kb.share_links WHERE created_by = $1`,
	} {
		if _, err := tx.Exec(ctx, q, userID); err != nil {
			return res, fmt.Errorf("kb: delete account: %w", err)
		}
	}
	if res.VoidRows, err = deleteVoidData(ctx, tx, tenantID, userID); err != nil {
		return res, err
	}
	return res, nil
}

// voidUserColumns are the tables of a set-aside schema that hold an account
// and the column that names it, in an order the foreign keys allow:
// documents first (their versions, tags, links and the rest cascade), then
// files, collections and the rows of the account on documents of others.
var voidUserColumns = []struct{ table, column string }{
	{"documents", "owner_id"},
	{"files", "owner_id"},
	{"collections", "owner_id"},
	{"versions", "author_id"},
	{"pins", "user_id"},
	{"reading_progress", "user_id"},
	{"chat_sources", "user_id"},
	{"chat_ai_snapshots", "user_id"},
	{"memory_undos", "user_id"},
	{"memory_settings", "user_id"},
	{"intel_items", "owner_id"},
	{"intel_sources", "owner_id"},
	{"intel_reader", "owner_id"},
	{"intel_sources_settled", "owner_id"},
	{"arch_items", "owner_id"},
	{"arch_sources", "owner_id"},
	{"arch_settings", "owner_id"},
	{"arch_joins", "owner_id"},
	{"arch_notes", "owner_id"},
	{"topic_art", "owner_id"},
	{"ai_rules", "owner_id"},
	{"ai_kit_versions", "owner_id"},
	{"ai_kit_plugins", "owner_id"},
	{"ai_kit_machines", "owner_id"},
	{"ai_kit_publish_lease", "owner_id"},
	{"operations", "user_id"},
	{"share_links", "created_by"},
}

// voidSchemas lists the set-aside schemas.
func voidSchemas(ctx context.Context, q interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}) ([]string, error) {
	rows, err := q.Query(ctx, `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'kb\_void\_%' ORDER BY nspname`)
	if err != nil {
		return nil, fmt.Errorf("kb: set-aside schemas: %w", err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("kb: set-aside schemas: %w", err)
	}
	return names, nil
}

// deleteVoidData deletes the rows of userID in every set-aside schema and
// queues the objects of its files there. An object a live file still uses
// stays (CollectObjects keeps it).
func deleteVoidData(ctx context.Context, tx pgx.Tx, tenantID string, userID int64) (int, error) {
	schemas, err := voidSchemas(ctx, tx)
	if err != nil {
		return 0, err
	}
	total := 0
	for _, schema := range schemas {
		ident := pgx.Identifier{schema}.Sanitize()
		for _, uc := range voidUserColumns {
			var exists, hasKey bool
			if err := tx.QueryRow(ctx, `
				SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3),
					EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = 'object_key')`,
				schema, uc.table, uc.column).Scan(&exists, &hasKey); err != nil {
				return total, fmt.Errorf("kb: set-aside schema %s: %w", schema, err)
			}
			if !exists {
				continue
			}
			table := ident + "." + pgx.Identifier{uc.table}.Sanitize()
			column := pgx.Identifier{uc.column}.Sanitize()
			if hasKey {
				if _, err := tx.Exec(ctx, `INSERT INTO public.kb_object_trash (object_key, tenant_id)
					SELECT object_key, $2 FROM `+table+` WHERE `+column+` = $1 AND object_key ~ '^kb/'
					ON CONFLICT (object_key) DO NOTHING`, userID, tenantID); err != nil {
					return total, fmt.Errorf("kb: set-aside schema %s: %w", schema, err)
				}
			}
			tag, err := tx.Exec(ctx, `DELETE FROM `+table+` WHERE `+column+` = $1`, userID)
			if err != nil {
				return total, fmt.Errorf("kb: set-aside schema %s: %w", schema, err)
			}
			total += int(tag.RowsAffected())
		}
	}
	return total, nil
}

// sweepDeletedAccounts deletes the knowledge base data of every account the
// chat deleted or is deleting: those whose DeleteAccount was refused at the
// time (legacy, the privacy log not applied yet) or cut short. It returns
// how many accounts it cleared.
func (s *Service) sweepDeletedAccounts(ctx context.Context) (int, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT DISTINCT o.owner_id FROM (
			SELECT owner_id FROM kb.documents WHERE tenant_id = $1
			UNION SELECT owner_id FROM kb.files WHERE tenant_id = $1
			UNION SELECT owner_id FROM kb.collections WHERE tenant_id = $1
		) o JOIN public.users u ON u.id = o.owner_id
		WHERE u.deletion_requested_at IS NOT NULL OR u.deleted_at IS NOT NULL
		ORDER BY o.owner_id LIMIT 100`, s.tenantID)
	if err != nil {
		return 0, fmt.Errorf("kb: deleted accounts: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return 0, fmt.Errorf("kb: deleted accounts: %w", err)
	}
	for i, id := range ids {
		if _, err := s.DeleteAccount(ctx, id); err != nil {
			return i, err
		}
	}
	return len(ids), nil
}

// dropExpiredVoids drops the set-aside schemas older than
// VoidRetentionDays, queueing the objects of their files first (an object a
// live file uses stays). It logs nothing: a set-aside schema is never
// served, and one that a restore brings back is past its time again.
func (s *Service) dropExpiredVoids(ctx context.Context) (int, error) {
	schemas, err := voidSchemas(ctx, s.pool)
	if err != nil {
		return 0, err
	}
	cutoff := s.now().Add(-VoidRetentionDays * day).Unix()
	dropped := 0
	for _, schema := range schemas {
		m := voidSchema.FindStringSubmatch(schema)
		if m == nil {
			continue // not set aside by this package: never dropped on a guess
		}
		at, err := strconv.ParseInt(m[1], 10, 64)
		if err != nil || at > cutoff {
			continue
		}
		ident := pgx.Identifier{schema}.Sanitize()
		err = s.write(ctx, OpDeleteAccount, func(tx pgx.Tx) error {
			var hasFiles bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM information_schema.columns
				WHERE table_schema = $1 AND table_name = 'files' AND column_name = 'object_key')`, schema).Scan(&hasFiles); err != nil {
				return fmt.Errorf("kb: drop %s: %w", schema, err)
			}
			if hasFiles {
				if _, err := tx.Exec(ctx, `INSERT INTO public.kb_object_trash (object_key, tenant_id)
					SELECT object_key, $1 FROM `+ident+`.files WHERE object_key ~ '^kb/'
					ON CONFLICT (object_key) DO NOTHING`, s.tenantID); err != nil {
					return fmt.Errorf("kb: drop %s: %w", schema, err)
				}
			}
			if _, err := tx.Exec(ctx, `DROP SCHEMA `+ident+` CASCADE`); err != nil {
				return fmt.Errorf("kb: drop %s: %w", schema, err)
			}
			return nil
		})
		if err != nil {
			return dropped, err
		}
		dropped++
	}
	return dropped, nil
}
