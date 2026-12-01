package kb

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// Status is the switch as a client shows it: what the chat serves and
// accepts now. Readable without Writable is the «Đang chuyển dữ liệu»
// screen.
type Status struct {
	// State is empty when the state file cannot be read.
	State State
	Hold  bool
	// Readable: each owner reads their own documents.
	Readable bool
	// Writable: content writes are accepted.
	Writable bool
	// Shared: public documents are served to others (and AI).
	Shared bool
	// FilesEnabled: files are stored and served.
	FilesEnabled bool
}

// Status reports the switch with the same checks the reads and writes make:
// a state file that cannot be read, or that differs from the database,
// closes everything; a database that does not hold the end of the privacy
// log serves each owner alone and accepts no write. It fails only when the
// database does not answer.
func (s *Service) Status(ctx context.Context) (Status, error) {
	out := Status{FilesEnabled: s.files != nil}
	sw, err := ReadSwitch(s.statePath)
	if err != nil {
		return out, nil
	}
	out.State, out.Hold = sw.State, sw.Hold
	err = pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if err := sw.sameAsAnchor(ctx, tx); err != nil {
			if errors.Is(err, ErrClosed) {
				return nil
			}
			return err
		}
		marks := s.logMarks(ctx, tx)
		if marks != nil && !errors.Is(marks, ErrClosed) {
			return marks
		}
		out.Readable = sw.AllowsRead(false)
		out.Shared = sw.AllowsRead(true) && marks == nil
		out.Writable = sw.AllowsWrite(OpContent) && marks == nil
		return nil
	})
	if err != nil {
		return Status{}, err
	}
	return out, nil
}
