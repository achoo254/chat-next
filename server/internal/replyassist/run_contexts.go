package replyassist

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"app.local/server/internal/namemarks"
	"github.com/jackc/pgx/v5"
)

const (
	// cleanEvery is how often contexts past their time are removed: one
	// lives at most its 15 minutes plus this.
	cleanEvery = time.Minute
	// cleanBatch bounds the contexts one statement removes.
	cleanBatch = 100
	// finishTimeout bounds ending a run whose result was refused.
	finishTimeout = 5 * time.Second
)

// profileVersion is a profile as a run was handed it.
type profileVersion struct {
	Revision    int64 `json:"revision"`
	Incarnation int64 `json:"incarnation"`
	// MayUpdate: the run read the AI fields, so its result may replace them.
	MayUpdate bool `json:"may_update"`
}

// handed is what a run was handed (reply_run_contexts). Its result writes
// only to the profiles in it.
type handed struct {
	Profiles map[int64]profileVersion
	// Marks: the run uses name marks, with Key.
	Marks bool
	Key   string
	// People are those whose names it was handed, and with Marks the only
	// ones its marks may stand for; Refs are those named in the texts it was
	// handed, whose names it may copy.
	People, Refs []int64
	Items        []sentItem
	// Through is the newest message the run was given to read; nil for a run
	// the previous binary began.
	Through *int64
	// Left is what is unread once the run is done; not known without Through.
	Left unread
}

// run is what the marks of the run's result may be.
func (h handed) run(owner int64) namemarks.Run {
	r := namemarks.Run{Key: h.Key, Owner: owner, Allowed: make(map[int64]bool, len(h.People))}
	for _, id := range h.People {
		r.Allowed[id] = true
	}
	return r
}

// sentItem is an open or closed item as a run was handed it.
type sentItem struct {
	ID        int64  `json:"id"`
	User      int64  `json:"user"`
	Chat      int64  `json:"chat"`
	Direction string `json:"direction"`
	// Due is in Unix seconds, 0 without one.
	Due int64 `json:"due"`
	// Hash is textHash of the text as it would be stored if copied back.
	Hash string `json:"hash"`
}

// textHash tells a copied text, whatever its white space.
func textHash(text string) string {
	sum := sha256.Sum256([]byte(namemarks.Normal(text, false)))
	return hex.EncodeToString(sum[:])
}

// keepHanded stores what run runID of owner's chat was handed.
func keepHanded(ctx context.Context, tx pgx.Tx, owner, chatID, runID int64, h handed) error {
	profiles, err := json.Marshal(h.Profiles)
	if err != nil {
		return fmt.Errorf("replyassist: encode run context: %w", err)
	}
	items, err := json.Marshal(append([]sentItem{}, h.Items...))
	if err != nil {
		return fmt.Errorf("replyassist: encode run context: %w", err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO reply_run_contexts (run_id, owner_id, chat_id, expires_at, profiles,
			name_marks, name_marks_key, people, ref_people, sent_items,
			through_seq, unread_after_seq, unread_before_seq)
		VALUES ($1, $2, $3, clock_timestamp() + interval '15 minutes', $4::jsonb, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)`,
		runID, owner, chatID, string(profiles), h.Marks, h.Key, union(h.People), union(h.Refs), string(items),
		h.Through, h.Left.After, h.Left.Before); err != nil {
		return fmt.Errorf("replyassist: store run context: %w", err)
	}
	return nil
}

// loadHanded reads and locks what run runID was handed, before the run is
// finished (which removes it). ErrRunNotFound when it is gone or past its
// time: the chat was hidden, left or cleared since, or the run took too
// long.
func loadHanded(ctx context.Context, tx pgx.Tx, runID int64) (handed, error) {
	var h handed
	var profiles, items []byte
	err := tx.QueryRow(ctx, `
		SELECT profiles, name_marks, name_marks_key, people, ref_people, sent_items,
			through_seq, unread_after_seq, unread_before_seq
		FROM reply_run_contexts WHERE run_id = $1 AND expires_at > clock_timestamp() FOR UPDATE`,
		runID).Scan(&profiles, &h.Marks, &h.Key, &h.People, &h.Refs, &items, &h.Through, &h.Left.After, &h.Left.Before)
	if errors.Is(err, pgx.ErrNoRows) {
		return h, ErrRunNotFound
	}
	if err != nil {
		return h, fmt.Errorf("replyassist: load run context: %w", err)
	}
	if err := errors.Join(json.Unmarshal(profiles, &h.Profiles), json.Unmarshal(items, &h.Items)); err != nil {
		return h, fmt.Errorf("replyassist: decode run context: %w", err)
	}
	return h, nil
}

// finishRefused ends the run of a result that will never be accepted, which
// removes what it was handed. A failure is only logged: the context expires.
func (s *Service) finishRefused(ctx context.Context, owner int64, r PutResult) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), finishTimeout)
	defer cancel()
	m := r.Request
	if err := s.inTx(ctx, owner, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			UPDATE reply_analysis_runs SET finished_at = now()
			WHERE id = $1 AND owner_id = $2 AND machine_id = $3 AND chat_id = $4 AND finished_at IS NULL`,
			m.GetRunId(), owner, r.MachineID, m.GetChatId())
		return err
	}); err != nil {
		s.logger.Warn("replyassist: refused run not finished", "run_id", m.GetRunId(), "err", err)
	}
}

// refusedForGood reports an error another try of the same result would get
// again: the chat may not be analysed any more, or the result is invalid.
func refusedForGood(err error) bool {
	var inv *invalidError
	return errors.As(err, &inv) || errors.Is(err, ErrChatNotFound) || errors.Is(err, ErrNotTelegram) || errors.Is(err, ErrHidden)
}

// CleanContexts removes the contexts of runs past their time, once at start
// and then every minute, until ctx ends.
func (s *Service) CleanContexts(ctx context.Context) {
	tick := time.NewTicker(cleanEvery)
	defer tick.Stop()
	for {
		if err := s.cleanContexts(ctx); err != nil && ctx.Err() == nil {
			s.logger.Warn("replyassist: removing run contexts failed", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

// cleanContexts removes them batch by batch; rows locked by someone else
// wait for the next round.
func (s *Service) cleanContexts(ctx context.Context) error {
	for {
		tag, err := s.pool.Exec(ctx, `
			WITH gone AS MATERIALIZED (
				SELECT run_id FROM reply_run_contexts WHERE expires_at <= clock_timestamp()
				ORDER BY run_id LIMIT $1 FOR UPDATE SKIP LOCKED)
			DELETE FROM reply_run_contexts c USING gone WHERE c.run_id = gone.run_id`, cleanBatch)
		if err != nil {
			return fmt.Errorf("replyassist: remove run contexts: %w", err)
		}
		if tag.RowsAffected() < cleanBatch {
			return nil
		}
	}
}
