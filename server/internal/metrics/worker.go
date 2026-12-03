package metrics

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"app.local/server/internal/chat"
	"github.com/jackc/pgx/v5"
)

// The source reader follows the outbox (ADR 0003) with a cursor of its own
// ("metrics" in outbox_cursors): a new, edited or deleted message in a chat
// some source reads wakes that source; the chat service's commit observer
// kicks it right after each commit. A source reads at most syncBatch new
// messages per pass, so a backfill of 90 days goes in steps. The cursor
// does not wait for gaps of open transactions: every sweepEvery, every
// source looks for new, edited and deleted messages anyway, which also
// covers a restart.
const (
	cursorName   = "metrics"
	outboxBatch  = 500
	outboxPasses = 10
	syncBatch    = 200
	lookupChunk  = 500
	tickEvery    = time.Second
	sweepEvery   = 5 * time.Minute
)

// Outbox reads the outbox (chat.Service).
type Outbox interface {
	ReadOutbox(ctx context.Context, afterID int64, limit int) ([]chat.OutboxRow, error)
}

// Kick wakes the source reader; it never blocks.
func (s *Service) Kick() {
	if s == nil {
		return
	}
	select {
	case s.kick <- struct{}{}:
	default:
	}
}

// syncer is the state of one source reader loop.
type syncer struct {
	s      *Service
	outbox Outbox
	logger *slog.Logger
	// pending sources to read again at the next pass, with whether to look
	// for changed messages too.
	pending map[int64]bool
}

// RunSources reads the sources until ctx ends.
func (s *Service) RunSources(ctx context.Context, outbox Outbox, logger *slog.Logger) {
	y := &syncer{s: s, outbox: outbox, logger: logger, pending: map[int64]bool{}}
	ticker := time.NewTicker(tickEvery)
	defer ticker.Stop()
	var lastSweep time.Time
	for {
		full := time.Since(lastSweep) >= sweepEvery
		if err := y.pass(ctx, full); err != nil && ctx.Err() == nil {
			logger.Error("metric sources: pass failed", "err", err)
		} else if full {
			lastSweep = time.Now()
		}
		select {
		case <-ctx.Done():
			return
		case <-s.kick:
		case <-ticker.C:
		}
	}
}

// pass consumes the outbox and reads the sources due: those of the chats
// that changed, file sources with a version not read yet (when they read
// new versions at once), those asked to read again, those with more to
// read, and every source when full.
func (y *syncer) pass(ctx context.Context, full bool) error {
	chats, err := y.consume(ctx)
	if err != nil {
		return err
	}
	chatIDs := make([]int64, 0, len(chats))
	for id := range chats {
		chatIDs = append(chatIDs, id)
	}
	pendingIDs := make([]int64, 0, len(y.pending))
	for id := range y.pending {
		pendingIDs = append(pendingIDs, id)
	}
	rows, err := y.s.pool.Query(ctx, `
		SELECT s.id, coalesce(s.chat_id, 0), s.reread, b.owner_id, b.id FROM metrics.sources s JOIN metrics.boards b ON b.id = s.board_id
		WHERE s.kind IN ('chat', 'file') AND NOT s.paused AND NOT b.paused
			AND (s.reread OR s.chat_id = ANY($1) OR s.id = ANY($2) OR $3
				OR s.kind = 'file' AND s.config @> '{"read_on_new": true}'
					AND EXISTS (SELECT 1 FROM metrics.file_versions v WHERE v.source_id = s.id AND v.id > s.read_seq))
		ORDER BY s.id`, chatIDs, pendingIDs, full)
	if err != nil {
		return fmt.Errorf("metrics: due sources: %w", err)
	}
	type due struct {
		id, chatID, owner, board int64
		reread                   bool
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (due, error) {
		var d due
		err := r.Scan(&d.id, &d.chatID, &d.reread, &d.owner, &d.board)
		return d, err
	})
	if err != nil {
		return fmt.Errorf("metrics: due sources: %w", err)
	}
	boards := map[int64]bool{}
	for _, d := range list {
		if !y.s.Enabled(d.owner) {
			delete(y.pending, d.id)
			continue
		}
		changes := full || d.reread || chats[d.chatID] || y.pending[d.id]
		boards[d.board] = true
		more, err := y.s.syncSource(ctx, d.id, changes)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			y.logger.Error("metric sources: reading a source failed", "source_id", d.id, "err", err)
			continue
		}
		if more {
			y.pending[d.id] = y.pending[d.id] && !changes
		} else {
			delete(y.pending, d.id)
		}
	}
	// Alerts: of the boards just read, and of every board on a full pass
	// (silence comes with time alone).
	var check []int64
	if full {
		if err := y.s.pruneDeadLetters(ctx); err != nil {
			y.logger.Error("metric sources: dropping old dead letters failed", "err", err)
		}
	} else {
		check = make([]int64, 0, len(boards))
		for id := range boards {
			check = append(check, id)
		}
		if len(check) == 0 {
			return nil
		}
	}
	if err := y.s.checkBoards(ctx, check); err != nil {
		y.logger.Error("metric sources: checking alerts failed", "err", err)
	}
	return nil
}

// consume moves the cursor over the new outbox rows and returns the chats
// with message changes: true when a message was edited or deleted, false
// for new messages only.
func (y *syncer) consume(ctx context.Context) (map[int64]bool, error) {
	chats := map[int64]bool{}
	for range outboxPasses {
		var n int
		err := pgx.BeginFunc(ctx, y.s.pool, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `
				INSERT INTO outbox_cursors (consumer, last_id) SELECT $1, coalesce(max(id), 0) FROM outbox
				ON CONFLICT (consumer) DO NOTHING`, cursorName); err != nil {
				return fmt.Errorf("metrics: create cursor: %w", err)
			}
			var last int64
			if err := tx.QueryRow(ctx, `SELECT last_id FROM outbox_cursors WHERE consumer = $1 FOR UPDATE`, cursorName).Scan(&last); err != nil {
				return fmt.Errorf("metrics: lock cursor: %w", err)
			}
			rows, err := y.outbox.ReadOutbox(ctx, last, outboxBatch)
			if err != nil {
				return err
			}
			n = len(rows)
			for _, r := range rows {
				last = max(last, r.ID)
				if r.ChatID == 0 {
					continue
				}
				// The outbox kinds of messages (package chat, ADR 0003).
				switch r.Kind {
				case "message_new":
					if _, seen := chats[r.ChatID]; !seen {
						chats[r.ChatID] = false
					}
				case "message_edit", "message_delete":
					chats[r.ChatID] = true
				}
			}
			if n == 0 {
				return nil
			}
			if _, err := tx.Exec(ctx, `UPDATE outbox_cursors SET last_id = $2, updated_at = now() WHERE consumer = $1`, cursorName, last); err != nil {
				return fmt.Errorf("metrics: save cursor: %w", err)
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
		if n < outboxBatch {
			break
		}
	}
	return chats, nil
}

// syncSource reads one source: messages changed since read (changes),
// everything again (when it asked to), then up to syncBatch new messages.
// It reports whether new messages may remain.
func (s *Service) syncSource(ctx context.Context, sourceID int64, changes bool) (bool, error) {
	more := false
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// The board before the source, as every writer does.
		var boardID int64
		err := tx.QueryRow(ctx, `
			SELECT b.id FROM metrics.boards b JOIN metrics.sources s ON s.board_id = b.id WHERE s.id = $1 FOR KEY SHARE OF b`,
			sourceID).Scan(&boardID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("metrics: lock board: %w", err)
		}
		src, err := scanSource(tx.QueryRow(ctx, `
			SELECT `+sourceColumns+` FROM metrics.sources s JOIN metrics.boards b ON b.id = s.board_id
			WHERE s.id = $1 FOR NO KEY UPDATE OF s SKIP LOCKED`, sourceID))
		if errors.Is(err, pgx.ErrNoRows) {
			more = true // another reader holds it; try again later
			return nil
		}
		if err != nil {
			return fmt.Errorf("metrics: load source: %w", err)
		}
		adapter, ok := s.adapters[src.Kind]
		if !ok {
			return nil
		}
		more, err = s.readSource(ctx, tx, adapter, src, changes)
		if errors.Is(err, ErrSourceUnavailable) {
			more = false
			_, err = tx.Exec(ctx, `UPDATE metrics.sources SET status = 'error', sync_error = 'chat_unavailable' WHERE id = $1`, sourceID)
			return err
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			UPDATE metrics.sources SET status = 'ok', sync_error = '' WHERE id = $1 AND (status <> 'ok' OR sync_error <> '')`, sourceID)
		return err
	})
	return more, err
}

func (s *Service) readSource(ctx context.Context, tx pgx.Tx, adapter Adapter, src sourceRow, changes bool) (bool, error) {
	ref := src.ref()
	st, err := loadSourceState(ctx, tx, ref)
	if err != nil {
		return false, err
	}
	// Messages change (edits, deletes); a file version never does, so a
	// file source looks its items up again only when asked to read again.
	if src.reread || changes && src.Kind == "chat" {
		rows, err := tx.Query(ctx, `SELECT external_ref FROM metrics.raw_items WHERE source_id = $1 ORDER BY seq NULLS LAST, id`, src.ID)
		if err != nil {
			return false, fmt.Errorf("metrics: raw item refs: %w", err)
		}
		refs, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return false, fmt.Errorf("metrics: raw item refs: %w", err)
		}
		for len(refs) > 0 {
			chunk := refs[:min(lookupChunk, len(refs))]
			refs = refs[len(chunk):]
			items, err := adapter.Lookup(ctx, tx, ref, chunk)
			if err != nil {
				return false, err
			}
			for _, it := range items {
				if err := st.ingest(ctx, tx, it, src.reread); err != nil {
					return false, err
				}
			}
		}
		if src.reread {
			if _, err := tx.Exec(ctx, `UPDATE metrics.sources SET reread = false WHERE id = $1`, src.ID); err != nil {
				return false, fmt.Errorf("metrics: read again done: %w", err)
			}
		}
	}
	batch, err := adapter.Fetch(ctx, tx, ref, src.readSeq, syncBatch)
	if err != nil {
		return false, err
	}
	for _, it := range batch.Items {
		if err := st.ingest(ctx, tx, it, false); err != nil {
			return false, err
		}
	}
	if batch.Next != src.readSeq {
		if _, err := tx.Exec(ctx, `UPDATE metrics.sources SET read_seq = $2 WHERE id = $1`, src.ID, batch.Next); err != nil {
			return false, fmt.Errorf("metrics: move read cursor: %w", err)
		}
	}
	return batch.More, nil
}
