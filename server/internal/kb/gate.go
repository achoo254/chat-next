package kb

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"

	"github.com/jackc/pgx/v5"
)

// Bounds of a write transaction: a write that hangs would hold a change of
// the switch for as long.
const writeTxSettings = `SET LOCAL lock_timeout = '10s'; SET LOCAL idle_in_transaction_session_timeout = '30s'`

// write runs fn in a transaction that may only commit while the switch
// allows op. The shared lock comes first and lasts to the end of the
// transaction; the file and the anchor are read after it, so a change of
// the switch waits for every write that saw the old value.
func (s *Service) write(ctx context.Context, op Op, fn func(tx pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, writeTxSettings); err != nil {
			return fmt.Errorf("kb: write settings: %w", err)
		}
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock_shared(`+switchLock+`)`); err != nil {
			return fmt.Errorf("kb: switch lock: %w", err)
		}
		sw, err := ReadSwitch(s.statePath)
		if err != nil {
			return err
		}
		if !sw.AllowsWrite(op) {
			return fmt.Errorf("%w: state %s, hold %t", ErrClosed, sw.State, sw.Hold)
		}
		if err := sw.sameAsAnchor(ctx, tx); err != nil {
			return err
		}
		if err := s.logMarks(ctx, tx); err != nil {
			return err
		}
		return fn(tx)
	})
}

// scope is what a read may return: the viewer's own documents, and public
// ones of others while the switch serves outsiders.
type scope struct {
	tenantID string
	viewer   int64
	others   bool
}

// args returns the parameters every readable() condition uses ($1 tenant,
// $2 viewer, $3 others), followed by extra ($4 on).
func (sc scope) args(extra ...any) []any {
	return append([]any{sc.tenantID, sc.viewer, sc.others}, extra...)
}

// readable is the one read rule, as a condition on the documents row alias
// d with the parameters of scope.args: in the tenant, not in the trash, its
// owner's account not being deleted, and the viewer's own or public while
// outsiders are served.
func readable(d string) string {
	return d + `.tenant_id = $1 AND ` + d + `.deleted_at IS NULL
		AND EXISTS (SELECT 1 FROM public.users o WHERE o.id = ` + d + `.owner_id
			AND o.deletion_requested_at IS NULL AND o.deleted_at IS NULL)
		AND (` + d + `.owner_id = $2 OR (` + d + `.is_public AND $3))`
}

// read runs fn in a read-only snapshot after checking that the switch
// serves the knowledge base and the viewer may use it. A guest is refused
// while outsiders are not served (the hold, or a database that does not
// hold the end of the privacy log); a user then reads only their own
// documents.
func (s *Service) read(ctx context.Context, v Viewer, fn func(tx pgx.Tx, sc scope) error) error {
	return pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		sw, err := ReadSwitch(s.statePath)
		if err != nil {
			return err
		}
		if !sw.AllowsRead(false) {
			return fmt.Errorf("%w: state %s", ErrClosed, sw.State)
		}
		if err := sw.sameAsAnchor(ctx, tx); err != nil {
			return err
		}
		// Until the privacy log is applied, a restored copy may hold what
		// was taken away since: only each owner reads, as under the hold.
		others := sw.AllowsRead(true) && s.logMarks(ctx, tx) == nil
		if v.guest() {
			if !others {
				return fmt.Errorf("%w: hold", ErrClosed)
			}
			return fn(tx, scope{tenantID: s.tenantID, others: true})
		}
		if err := activeUser(ctx, tx, s.tenantID, v.UserID, false); err != nil {
			return err
		}
		return fn(tx, scope{tenantID: s.tenantID, viewer: v.UserID, others: others})
	})
}

// activeUser refuses a user who is unknown in the tenant or whose account
// is being deleted. lock holds the user row until the transaction ends, so
// an account deletion that starts meanwhile waits for the write.
func activeUser(ctx context.Context, tx pgx.Tx, tenantID string, userID int64, lock bool) error {
	q := `SELECT deletion_requested_at IS NULL AND deleted_at IS NULL FROM public.users WHERE id = $1 AND tenant_id = $2`
	if lock {
		q += ` FOR SHARE`
	}
	var active bool
	err := tx.QueryRow(ctx, q, userID, tenantID).Scan(&active)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !active) {
		return ErrForbidden
	}
	if err != nil {
		return fmt.Errorf("kb: read user: %w", err)
	}
	return nil
}

// writer checks that v may write at all (a signed-in, active user) inside
// a write transaction.
func (s *Service) writer(ctx context.Context, tx pgx.Tx, v Viewer) error {
	if v.guest() {
		return ErrForbidden
	}
	return activeUser(ctx, tx, s.tenantID, v.UserID, true)
}

var opIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

// once runs do at most once per operation id of the user: the same id
// again returns the stored result, and an id sent with another request
// fails with ErrOpReused. Without an id, do just runs. It must run inside
// the write transaction of do, so the result is stored with the change or
// not at all; a concurrent request with the same id waits for it.
func once[Req, Res any](ctx context.Context, tx pgx.Tx, userID int64, opID, kind string, req Req, do func() (Res, error)) (Res, error) {
	var zero Res
	if opID == "" {
		return do()
	}
	if !opIDPattern.MatchString(opID) {
		return zero, invalid("operation id must be 1 to 128 letters, digits or . _ : -")
	}
	hash, err := opHash(kind, req)
	if err != nil {
		return zero, err
	}
	tag, err := tx.Exec(ctx, `
		INSERT INTO kb.operations (user_id, op_id, kind, request_hash) VALUES ($1, $2, $3, $4)
		ON CONFLICT (user_id, op_id) DO NOTHING`, userID, opID, kind, hash[:])
	if err != nil {
		return zero, fmt.Errorf("kb: operation: %w", err)
	}
	if tag.RowsAffected() == 0 {
		var storedKind string
		var storedHash, result []byte
		if err := tx.QueryRow(ctx, `SELECT kind, request_hash, result FROM kb.operations WHERE user_id = $1 AND op_id = $2`,
			userID, opID).Scan(&storedKind, &storedHash, &result); err != nil {
			return zero, fmt.Errorf("kb: operation: %w", err)
		}
		if storedKind != kind || string(storedHash) != string(hash[:]) || result == nil {
			return zero, ErrOpReused
		}
		var res Res
		if err := json.Unmarshal(result, &res); err != nil {
			return zero, fmt.Errorf("kb: operation result: %w", err)
		}
		return res, nil
	}
	res, err := do()
	if err != nil {
		return zero, err
	}
	out, err := json.Marshal(res)
	if err != nil {
		return zero, fmt.Errorf("kb: operation result: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE kb.operations SET result = $3 WHERE user_id = $1 AND op_id = $2`, userID, opID, out); err != nil {
		return zero, fmt.Errorf("kb: operation result: %w", err)
	}
	return res, nil
}

// opHash is the fingerprint of a request sent with an operation id: its
// kind and its JSON.
func opHash[Req any](kind string, req Req) ([32]byte, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return [32]byte{}, fmt.Errorf("kb: operation request: %w", err)
	}
	return sha256.Sum256(append([]byte(kind+"\n"), body...)), nil
}

// replayed returns the stored result of the operation id when the same
// request already completed under it (done true), ErrOpReused when another
// request used it, and done false when it was never used or is still
// running. A write that does work before its transaction (a file upload)
// asks first, so a retry gets the first answer instead of doing it again.
func replayed[Req, Res any](ctx context.Context, tx pgx.Tx, userID int64, opID, kind string, req Req) (res Res, done bool, err error) {
	if opID == "" {
		return res, false, nil
	}
	if !opIDPattern.MatchString(opID) {
		return res, false, invalid("operation id must be 1 to 128 letters, digits or . _ : -")
	}
	hash, err := opHash(kind, req)
	if err != nil {
		return res, false, err
	}
	var storedKind string
	var storedHash, result []byte
	err = tx.QueryRow(ctx, `SELECT kind, request_hash, result FROM kb.operations WHERE user_id = $1 AND op_id = $2`,
		userID, opID).Scan(&storedKind, &storedHash, &result)
	if errors.Is(err, pgx.ErrNoRows) {
		return res, false, nil
	}
	if err != nil {
		return res, false, fmt.Errorf("kb: operation: %w", err)
	}
	if storedKind != kind || string(storedHash) != string(hash[:]) {
		return res, false, ErrOpReused
	}
	if result == nil {
		return res, false, nil
	}
	if err := json.Unmarshal(result, &res); err != nil {
		return res, false, fmt.Errorf("kb: operation result: %w", err)
	}
	return res, true, nil
}

// writeOnce is a write of op by v, run at most once per operation id.
func writeOnce[Req, Res any](ctx context.Context, s *Service, v Viewer, opID, kind string, req Req, do func(tx pgx.Tx) (Res, error)) (Res, error) {
	var res Res
	err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
		if err := s.writer(ctx, tx, v); err != nil {
			return err
		}
		var err error
		res, err = once(ctx, tx, v.UserID, opID, kind, req, func() (Res, error) { return do(tx) })
		return err
	})
	return res, err
}
