package kb

import (
	"bytes"
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// EnablePrivacyLog connects the privacy log (privacy_log.go) and reconciles
// it with the database. It is called once, before the service serves
// requests, and is required while KB_ENABLED is set: without it every change
// that must be logged is refused. A log that does not hold what the database
// depends on does not fail it: the knowledge base stays closed, and the
// returned error says why.
func (s *Service) EnablePrivacyLog(ctx context.Context, cfg LogConfig) error {
	l, err := openPrivacyLog(cfg)
	if err != nil {
		return err
	}
	s.log = l
	return l.reconcile(ctx, s.pool)
}

// logMarks refuses while the database does not hold the end of the privacy
// log: schema kb was restored and the log not applied (the two marks
// differ), the whole database was restored over the log (the anchor is older
// than the last committed event the process knows), or the log is damaged.
// Reads then serve each owner only; writes are refused. It must run as a
// statement of its own after the switch lock, like sameAsAnchor.
func (s *Service) logMarks(ctx context.Context, q rowQuerier) error {
	var anchorSeq, markSeq int64
	var anchorHash, markHash []byte
	if err := q.QueryRow(ctx, `SELECT a.log_seq, a.log_hash, m.log_seq, m.log_hash FROM public.kb_anchor a, kb.log_mark m
		WHERE a.id = 1 AND m.id = 1`).Scan(&anchorSeq, &anchorHash, &markSeq, &markHash); err != nil {
		return fmt.Errorf("kb: read log marks: %w", err)
	}
	if anchorSeq != markSeq || !bytes.Equal(anchorHash, markHash) {
		return fmt.Errorf("%w: schema kb holds privacy log frame %d, the database %d; apply the log", ErrClosed, markSeq, anchorSeq)
	}
	if s.log == nil {
		return nil
	}
	confirmed, damaged := s.log.health()
	if damaged != nil {
		return damaged
	}
	if anchorSeq < confirmed {
		return fmt.Errorf("%w: the database holds privacy log frame %d, the log %d; apply the log", ErrClosed, anchorSeq, confirmed)
	}
	return nil
}

// recorder collects the events of one write transaction.
type recorder struct{ events []Event }

func (r *recorder) record(ev Event) { r.events = append(r.events, ev) }

// writeLogged is write for changes that take something away: fn records
// their events, which are appended to the privacy log and made durable
// inside the transaction, after fn and before the commit. When the log
// cannot be written the transaction rolls back and the change fails. It
// returns nil only once the events are on the disk and the transaction
// committed.
func (s *Service) writeLogged(ctx context.Context, op Op, fn func(tx pgx.Tx, rec *recorder) error) error {
	var last frame
	logged := false
	err := s.write(ctx, op, func(tx pgx.Tx) error {
		rec := &recorder{}
		if err := fn(tx, rec); err != nil {
			return err
		}
		if len(rec.events) == 0 {
			return nil
		}
		var err error
		last, err = s.appendEvents(ctx, tx, rec.events)
		logged = err == nil
		return err
	})
	if err != nil || !logged {
		return err
	}
	// The change stands. A commit frame that cannot be written is supplied
	// later (the next event's base, or reconcile at start); the failed
	// write already refuses every later append until restart.
	_, _ = s.log.append(context.WithoutCancel(ctx), frameCommit, last.seq, last.seq, last.hash, nil)
	return nil
}

// appendEvents locks both marks, appends evs and moves the marks to the
// last frame, in the caller's transaction.
func (s *Service) appendEvents(ctx context.Context, tx pgx.Tx, evs []Event) (frame, error) {
	if s.log == nil {
		return frame{}, fmt.Errorf("%w: no privacy log is configured", ErrClosed)
	}
	var seq int64
	var hash []byte
	// The anchor first, then the mark: the same rows in the same order in
	// every transaction.
	if err := tx.QueryRow(ctx, `SELECT log_seq, log_hash FROM public.kb_anchor WHERE id = 1 FOR UPDATE`).Scan(&seq, &hash); err != nil {
		return frame{}, fmt.Errorf("kb: lock anchor: %w", err)
	}
	var same bool
	if err := tx.QueryRow(ctx, `SELECT log_seq = $1 AND log_hash = $2 FROM kb.log_mark WHERE id = 1 FOR UPDATE`, seq, hash).Scan(&same); err != nil {
		return frame{}, fmt.Errorf("kb: lock log mark: %w", err)
	}
	if !same {
		return frame{}, fmt.Errorf("%w: schema kb was restored and the privacy log not applied", ErrClosed)
	}
	base := seq
	var last frame
	for i := range evs {
		f, err := s.log.append(ctx, frameEvent, base, seq, hash, &evs[i])
		if err != nil {
			return frame{}, err
		}
		last, seq, hash = f, f.seq, f.hash
	}
	if err := afterAppend(); err != nil {
		return frame{}, err
	}
	if err := setMarks(ctx, tx, last.seq, last.hash); err != nil {
		return frame{}, err
	}
	return last, nil
}

// afterAppend runs between the append and the end of the transaction
// (tests make the database fail there).
var afterAppend = func() error { return nil }

// setMarks moves both marks to frame seq.
func setMarks(ctx context.Context, tx pgx.Tx, seq int64, hash []byte) error {
	if hash == nil {
		hash = []byte{}
	}
	if _, err := tx.Exec(ctx, `UPDATE public.kb_anchor SET log_seq = $1, log_hash = $2 WHERE id = 1`, seq, hash); err != nil {
		return fmt.Errorf("kb: update anchor: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE kb.log_mark SET log_seq = $1, log_hash = $2 WHERE id = 1`, seq, hash); err != nil {
		return fmt.Errorf("kb: update log mark: %w", err)
	}
	return nil
}

// writeOnceLogged is writeOnce for changes that record events. A repeated
// operation id returns the stored result and records nothing again.
func writeOnceLogged[Req, Res any](ctx context.Context, s *Service, v Viewer, opID, kind string, req Req, do func(tx pgx.Tx, rec *recorder) (Res, error)) (Res, error) {
	var res Res
	err := s.writeLogged(ctx, OpContent, func(tx pgx.Tx, rec *recorder) error {
		if err := s.writer(ctx, tx, v); err != nil {
			return err
		}
		var err error
		res, err = once(ctx, tx, v.UserID, opID, kind, req, func() (Res, error) { return do(tx, rec) })
		return err
	})
	return res, err
}

// hiddenChain reports whether collection id (empty: the top level) is
// hidden from AI by itself or by a collection above it.
func hiddenChain(ctx context.Context, tx pgx.Tx, id string) (bool, error) {
	if id == "" {
		return false, nil
	}
	var hidden bool
	err := tx.QueryRow(ctx, `
		WITH RECURSIVE up (id, parent_id, hidden_from_ai) AS (
			SELECT id, parent_id, hidden_from_ai FROM kb.collections WHERE id = $1
			UNION
			SELECT c.id, c.parent_id, c.hidden_from_ai FROM kb.collections c JOIN up ON c.id = up.parent_id
		)
		SELECT coalesce(bool_or(hidden_from_ai), false) FROM up`, id).Scan(&hidden)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return false, fmt.Errorf("kb: collection chain: %w", err)
	}
	return hidden, nil
}

// recordSharedEdit logs a new version of a document that others can read
// (public, or with a live share link): a restored copy with the older text
// then stops being shared (EventSharedEdit). Edits of documents nobody else
// reads are not logged: restoring their older text shows it to no one new.
func (s *Service) recordSharedEdit(ctx context.Context, tx pgx.Tx, rec *recorder, before, after Document) error {
	if after.Version <= before.Version {
		return nil
	}
	shared, err := s.isShared(ctx, tx, before)
	if err != nil {
		return err
	}
	if shared {
		rec.record(Event{Kind: EventSharedEdit, Doc: before.ID, Version: after.Version, At: s.now().Unix()})
	}
	return nil
}

// isShared reports whether others can read d: it is public, or has a live
// share link. The caller holds d's row lock, so the answer holds to the
// end of its transaction for every change that locks the document.
func (s *Service) isShared(ctx context.Context, tx pgx.Tx, d Document) (bool, error) {
	if d.IsPublic {
		return true, nil
	}
	var shared bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.share_links WHERE document_id = $1 AND revoked_at IS NULL
		AND (expires_at IS NULL OR expires_at > $2))`, d.ID, s.now()).Scan(&shared); err != nil {
		return false, fmt.Errorf("kb: share links: %w", err)
	}
	return shared, nil
}
