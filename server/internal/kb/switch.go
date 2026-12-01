package kb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
)

// State is where the knowledge base is read and written while it moves from
// the previous knowledge base into the chat (ADR 0035).
type State string

// The states, in the only order they are reached.
const (
	// StateLegacy: the previous knowledge base reads and writes; the chat
	// neither serves nor accepts anything.
	StateLegacy State = "legacy"
	// StateFrozen: nothing is written anywhere except the import into the
	// chat and account deletion; the previous knowledge base still reads.
	StateFrozen State = "frozen"
	// StateChatRead: the chat serves reads; only account deletion writes.
	StateChatRead State = "chat-read"
	// StateChat: the chat reads and writes. Never left once reached.
	StateChat State = "chat"
)

// knownStates are the states this binary understands; a file naming any
// other refuses everything.
var knownStates = []State{StateLegacy, StateFrozen, StateChatRead, StateChat}

// moves are the allowed changes of state. Going back to legacy takes a new
// epoch; nothing leaves chat.
var moves = map[State][]State{
	StateLegacy:   {StateFrozen},
	StateFrozen:   {StateChatRead, StateLegacy},
	StateChatRead: {StateChat, StateLegacy},
	StateChat:     {},
}

// Op is what a write is for; the switch lets each in at different states.
type Op int

// The kinds of write.
const (
	// OpContent changes knowledge base content (documents, collections,
	// pins, the trash and its purge).
	OpContent Op = iota
	// OpImport copies the previous knowledge base into the chat.
	OpImport
	// OpDeleteAccount removes a deleted account's knowledge base data.
	OpDeleteAccount
)

// ErrClosed refuses a read or a write under the current switch: a state
// that does not allow it, a hold, or a state file that is missing, damaged
// or differs from the database.
var ErrClosed = errors.New("kb: closed")

// switchFormat is the format of the state file this binary writes and reads.
const switchFormat = 1

// maxSwitchFile bounds what is read of the state file.
const maxSwitchFile = 4 << 10

// Switch is the knowledge base switch: its state, its epoch (one more on
// every change, never lower) and the hold flag. Hold is not a state: it is
// allowed in any state, chat included, and stops content writes, the import,
// and serving outsiders and AI (a restore needs that after the state may no
// longer go back).
type Switch struct {
	Epoch int64
	State State
	Hold  bool
}

// switchFile is the JSON of the state file; Sum guards against damage and
// hand edits.
type switchFile struct {
	Format int    `json:"format"`
	Epoch  int64  `json:"epoch"`
	State  State  `json:"state"`
	Hold   bool   `json:"hold"`
	Sum    string `json:"sum"`
}

func (f switchFile) sum() string {
	h := sha256.Sum256(fmt.Appendf(nil, "kb switch\n%d\n%d\n%s\n%t", f.Format, f.Epoch, f.State, f.Hold))
	return hex.EncodeToString(h[:])
}

// AllowsWrite reports whether op may commit in the chat.
func (s Switch) AllowsWrite(op Op) bool {
	switch op {
	case OpContent:
		return s.State == StateChat && !s.Hold
	case OpImport:
		return s.State == StateFrozen && !s.Hold
	case OpDeleteAccount:
		// The imported copy exists from frozen on: an account deleted then
		// must go from it too. A hold does not stop it.
		return s.State == StateFrozen || s.State == StateChatRead || s.State == StateChat
	}
	return false
}

// AllowsRead reports whether the chat serves the knowledge base: to the
// owner of a document (exposed false), or to anyone else and AI (exposed
// true), which the hold turns off.
func (s Switch) AllowsRead(exposed bool) bool {
	return (s.State == StateChatRead || s.State == StateChat) && (!exposed || !s.Hold)
}

// ReadSwitch reads the state file strictly: anything missing, unreadable,
// damaged, unknown to this binary or followed by more data is an error that
// wraps ErrClosed, and an error refuses reads, writes and changes.
func ReadSwitch(path string) (Switch, error) {
	f, err := os.Open(path)
	if err != nil {
		return Switch{}, fmt.Errorf("%w: switch file: %w", ErrClosed, err)
	}
	defer func() { _ = f.Close() }()
	b, err := io.ReadAll(io.LimitReader(f, maxSwitchFile+1))
	if err != nil {
		return Switch{}, fmt.Errorf("%w: switch file: %w", ErrClosed, err)
	}
	if len(b) > maxSwitchFile {
		return Switch{}, fmt.Errorf("%w: switch file: too large", ErrClosed)
	}
	var sf switchFile
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&sf); err != nil {
		return Switch{}, fmt.Errorf("%w: switch file: not valid", ErrClosed)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return Switch{}, fmt.Errorf("%w: switch file: data after the object", ErrClosed)
	}
	if sf.Format != switchFormat || sf.Epoch < 1 || sf.Sum != sf.sum() {
		return Switch{}, fmt.Errorf("%w: switch file: damaged or of another format", ErrClosed)
	}
	if !slices.Contains(knownStates, sf.State) {
		return Switch{}, fmt.Errorf("%w: switch file: state %q is unknown to this binary", ErrClosed, sf.State)
	}
	return Switch{Epoch: sf.Epoch, State: sf.State, Hold: sf.Hold}, nil
}

func writeSwitch(path string, s Switch) error {
	sf := switchFile{Format: switchFormat, Epoch: s.Epoch, State: s.State, Hold: s.Hold}
	sf.Sum = sf.sum()
	b, err := json.Marshal(sf)
	if err != nil {
		return err
	}
	return replaceFile(path, append(b, '\n'))
}

// switchLock is the advisory lock between writes (shared, to the end of
// their transaction) and changes of the switch (exclusive).
const switchLock = `hashtextextended('kb:switch', 0)`

// rowQuerier is a connection or a transaction.
type rowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// sameAsAnchor compares the file with public.kb_anchor. A restore of the
// file or of the database, or a change cut short, makes them differ. It must
// run as a statement of its own after the lock: a statement that also takes
// the lock reads from a snapshot older than it.
func (s Switch) sameAsAnchor(ctx context.Context, q rowQuerier) error {
	var epoch int64
	var state string
	if err := q.QueryRow(ctx, `SELECT switch_epoch, switch_state FROM public.kb_anchor WHERE id = 1`).Scan(&epoch, &state); err != nil {
		return fmt.Errorf("kb: read anchor: %w", err)
	}
	if epoch != s.Epoch || State(state) != s.State {
		return fmt.Errorf("%w: switch file has epoch %d (%s), the database %d (%s)", ErrClosed, s.Epoch, s.State, epoch, state)
	}
	return nil
}

// Connect opens a database session of its own for Change and Sync; closing
// it releases the session lock they take.
type Connect func(ctx context.Context) (*pgx.Conn, error)

// changeHook is called by Change between its steps (tests).
var changeHook = func(string, *pgx.Conn) {}

// Change moves the switch to what next returns from the current value: the
// same state with another hold, or an allowed move. When it returns nil, no
// write that the old value allowed can still commit, and the database
// anchor follows the file. A missing file is made (as legacy) only when the
// database has never seen a switch and no privacy log record was applied.
//
// An error after the file was written (syncing its directory, updating the
// anchor) leaves the new file in place with the anchor behind: writes stay
// refused until Sync.
func Change(ctx context.Context, connect Connect, path string, next func(Switch) (Switch, error)) error {
	guard, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return fmt.Errorf("kb: switch lock file: %w", err)
	}
	defer func() { _ = guard.Close() }()
	if err := syscall.Flock(int(guard.Fd()), syscall.LOCK_EX); err != nil {
		return fmt.Errorf("kb: switch lock file: %w", err)
	}
	defer func() { _ = syscall.Flock(int(guard.Fd()), syscall.LOCK_UN) }()
	if err := removeStaleTemps(path); err != nil {
		return fmt.Errorf("kb: switch: %w", err)
	}

	conn, err := connect(ctx)
	if err != nil {
		return fmt.Errorf("kb: switch: connect: %w", err)
	}
	defer func() { _ = conn.Close(context.WithoutCancel(ctx)) }()
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock(`+switchLock+`)`); err != nil {
		return fmt.Errorf("kb: switch lock: %w", err)
	}
	changeHook("locked", conn)

	cur, err := ReadSwitch(path)
	fresh := false
	switch {
	case errors.Is(err, os.ErrNotExist):
		var epoch, logSeq int64
		if qerr := conn.QueryRow(ctx, `SELECT switch_epoch, log_seq FROM public.kb_anchor WHERE id = 1`).Scan(&epoch, &logSeq); qerr != nil {
			return fmt.Errorf("kb: read anchor: %w", qerr)
		}
		if epoch != 0 || logSeq != 0 {
			return fmt.Errorf("%w: the switch file is gone; it is not made again from nothing", ErrClosed)
		}
		cur, fresh = Switch{State: StateLegacy}, true
	case err != nil:
		return err
	default:
		if err := cur.sameAsAnchor(ctx, conn); err != nil {
			return err
		}
	}
	want, err := next(cur)
	if err != nil {
		return err
	}
	if !fresh && want.State == cur.State && want.Hold == cur.Hold {
		return fmt.Errorf("kb: the switch is already %s with hold %t", cur.State, cur.Hold)
	}
	if want.State != cur.State && !slices.Contains(moves[cur.State], want.State) {
		return fmt.Errorf("kb: %s to %s is not allowed", cur.State, want.State)
	}
	// An import is void once the switch is back in legacy, and only a done,
	// verified import may be served: both are settled before the file
	// changes, under the exclusive lock.
	switch {
	case want.State == StateLegacy && cur.State != StateLegacy:
		if err := voidImport(ctx, conn, time.Now()); err != nil {
			return err
		}
	case cur.State == StateFrozen && want.State == StateChatRead:
		if err := importReady(ctx, conn); err != nil {
			return err
		}
	}
	want.Epoch = cur.Epoch + 1
	if err := writeSwitch(path, want); err != nil {
		return fmt.Errorf("kb: write switch file (it may hold the new value; run sync): %w", err)
	}
	changeHook("written", conn)

	// The lock goes with its session. If the session was lost, a write may
	// have started under the old value before the file changed: take the
	// lock again on a new session, which waits for it.
	var held bool
	if err := conn.QueryRow(ctx, `SELECT count(*) > 0 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND mode = 'ExclusiveLock' AND granted`).Scan(&held); err != nil || !held {
		again, cerr := connect(ctx)
		if cerr != nil {
			return fmt.Errorf("kb: the switch changed but writes may be running; run sync: %w", cerr)
		}
		defer func() { _ = again.Close(context.WithoutCancel(ctx)) }()
		if _, err := again.Exec(ctx, `SELECT pg_advisory_lock(`+switchLock+`)`); err != nil {
			return fmt.Errorf("kb: the switch changed but writes may be running; run sync: %w", err)
		}
		conn = again
	}
	return syncAnchor(ctx, conn, path)
}

// syncAnchor brings the anchor up to the file, never the other way, and
// never away from chat.
func syncAnchor(ctx context.Context, conn *pgx.Conn, path string) error {
	s, err := ReadSwitch(path)
	if err != nil {
		return err
	}
	tag, err := conn.Exec(ctx, `
		UPDATE public.kb_anchor SET switch_epoch = $1, switch_state = $2
		WHERE id = 1
			AND (switch_epoch < $1 OR (switch_epoch = $1 AND switch_state = $2))
			AND (switch_state <> 'chat' OR $2 = 'chat')`, s.Epoch, string(s.State))
	if err != nil {
		return fmt.Errorf("kb: update anchor: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%w: the database has seen a later switch than this file", ErrClosed)
	}
	return nil
}

// Sync finishes a change that was cut short, and reopens after a restore of
// the whole database (once the privacy log is applied). It waits for the
// running writes first.
func Sync(ctx context.Context, connect Connect, path string) error {
	conn, err := connect(ctx)
	if err != nil {
		return fmt.Errorf("kb: sync: connect: %w", err)
	}
	defer func() { _ = conn.Close(context.WithoutCancel(ctx)) }()
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock(`+switchLock+`)`); err != nil {
		return fmt.Errorf("kb: switch lock: %w", err)
	}
	return syncAnchor(ctx, conn, path)
}
