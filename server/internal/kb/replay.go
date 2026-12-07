package kb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ReplayOptions say what a replay may rely on.
type ReplayOptions struct {
	// GnupgHome holds the secret key of the log, brought to the server for
	// the replay only. Empty: the key is lost; nothing can be read, and the
	// knowledge base stays closed after everything was made private.
	GnupgHome string
	// KBOnly says that only schema kb was restored: public.users and
	// public.kb_anchor are the present ones.
	KBOnly bool
	// MinSeq and MinHash are the last frame the off-server copy holds (0:
	// unknown). A log that ends before it lost its end.
	MinSeq  int64
	MinHash []byte
}

// ReplayReport says what a replay did.
type ReplayReport struct {
	// From is the frame the restored schema holds; Until the end of the
	// log after the replay.
	From, Until int64
	// Complete: every frame after From was there and in one chain. Gap
	// says what is missing otherwise.
	Complete bool
	Gap      string
	// Applied counts the events applied, by kind.
	Applied map[string]int
	// Softened are purges that never committed: hidden, not deleted.
	Softened int
	// AccountsDeleted are accounts whose data went because the chat has
	// them deleted.
	AccountsDeleted int
	// AllPrivate: every link was revoked and every document made private
	// and hidden from AI, because the log could not be applied.
	AllPrivate bool
	// Reset: the damaged files were set aside and a new chain started.
	Reset bool
	// Open: both marks now hold the end of the log, so the knowledge base
	// opens once the hold is lifted. Closed says why not otherwise.
	Open   bool
	Closed string
}

// replayHook is called inside the replay transaction before it commits
// (tests).
var replayHook = func() error { return nil }

// Replay applies the privacy log to a restored database (schema kb alone,
// or the whole database), in one transaction under the exclusive switch
// lock, from the frame schema kb holds (kb.log_mark) to the end, and only
// then moves both marks to the end, which reopens the knowledge base.
//
// When frames are missing, out of order or damaged, or the off-server copy
// knows of a later end, every link is revoked and every document made
// private and hidden from AI instead. It reopens only after a restore of
// schema kb alone, where the present users table tells the deleted accounts
// (their data goes), and then starts a new chain. An unknown event kind, a
// body that does not open with the key, or a frame of another chain fails
// the replay and changes nothing. Without the key, or when deleted accounts
// cannot be told, the knowledge base stays closed after everything was made
// private.
func Replay(ctx context.Context, pool *pgxpool.Pool, tenantID string, cfg LogConfig, opts ReplayOptions) (ReplayReport, error) {
	l, err := openPrivacyLog(cfg)
	if err != nil {
		return ReplayReport{}, err
	}
	rep := ReplayReport{Applied: map[string]int{}}
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		rep = ReplayReport{Applied: map[string]int{}}
		if _, err := tx.Exec(ctx, `SET LOCAL lock_timeout = '30s'`); err != nil {
			return fmt.Errorf("kb: replay: %w", err)
		}
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(`+switchLock+`)`); err != nil {
			return fmt.Errorf("kb: switch lock: %w", err)
		}
		var anchor, mark int64
		var anchorHash, markHash []byte
		if err := tx.QueryRow(ctx, `SELECT log_seq, log_hash FROM public.kb_anchor WHERE id = 1 FOR UPDATE`).Scan(&anchor, &anchorHash); err != nil {
			return fmt.Errorf("kb: read anchor: %w", err)
		}
		if err := tx.QueryRow(ctx, `SELECT log_seq, log_hash FROM kb.log_mark WHERE id = 1 FOR UPDATE`).Scan(&mark, &markHash); err != nil {
			return fmt.Errorf("kb: read log mark: %w", err)
		}
		frames, gap := readLog(l.dir)
		if errors.Is(gap, errTorn) {
			gap = nil // a frame cut by a crash never took effect
		}
		if gap != nil && !errors.Is(gap, ErrLogDamaged) {
			return gap
		}
		// A replay that left the knowledge base closed marked the frame it
		// started from as closed; a later replay starts from it again.
		if fr, ok := findFrame(frames, mark); ok && bytes.Equal(markHash, closedMark(fr.hash)) {
			markHash = fr.hash
		} else if mark == 0 && bytes.Equal(markHash, closedMark(nil)) {
			markHash = []byte{}
		}
		var end int64
		var endHash []byte
		if n := len(frames); n > 0 {
			end, endHash = frames[n-1].seq, frames[n-1].hash
		}
		rep.From, rep.Until = mark, end
		rep.Gap = logGap(frames, gap, anchor, anchorHash, mark, markHash, opts)
		rep.Complete = rep.Gap == ""
		confirmed := confirmedIn(frames)
		usersKnown := opts.KBOnly && anchor >= confirmed && anchor >= mark
		committed := func(seq int64) bool { return seq <= anchor || confirmed >= seq }

		switch {
		case rep.Complete && opts.GnupgHome != "":
			for _, f := range frames {
				if f.kind != frameEvent || f.seq <= mark {
					continue
				}
				ev, err := openEvent(ctx, f, opts.GnupgHome)
				if err != nil {
					return err
				}
				if err := applyEvent(ctx, tx, tenantID, ev, committed(f.seq), usersKnown, &rep); err != nil {
					return err
				}
			}
		default:
			if err := makeAllPrivate(ctx, tx); err != nil {
				return err
			}
			rep.AllPrivate = true
			switch {
			case opts.GnupgHome == "":
				rep.Closed = "the decryption key of the privacy log was not given"
			case !usersKnown:
				rep.Closed = "the privacy log is incomplete and the deleted accounts cannot be told: " + rep.Gap
			}
		}
		if usersKnown {
			n, err := deleteGoneAccounts(ctx, tx, tenantID)
			if err != nil {
				return err
			}
			rep.AccountsDeleted += n
		}
		if err := replayHook(); err != nil {
			return err
		}
		if rep.Closed != "" {
			// What was taken away stays so, and the marks are set apart:
			// lifting the hold does not open the knowledge base.
			_, err := tx.Exec(ctx, `UPDATE kb.log_mark SET log_hash = $1 WHERE id = 1`, closedMark(markHash))
			if err != nil {
				return fmt.Errorf("kb: replay: %w", err)
			}
			return nil
		}
		if !rep.Complete {
			f, err := resetLog(ctx, l, max(anchor, mark, end, opts.MinSeq))
			if err != nil {
				return err
			}
			end, endHash, rep.Reset, rep.Until = f.seq, f.hash, true, f.seq
		}
		if err := setMarks(ctx, tx, end, endHash); err != nil {
			return err
		}
		rep.Open = true
		return nil
	})
	return rep, err
}

// logGap says what makes frames unusable for a replay from mark, or "".
func logGap(frames []frame, damage error, anchor int64, anchorHash []byte, mark int64, markHash []byte, opts ReplayOptions) string {
	has := func(seq int64, hash []byte) bool {
		f, ok := findFrame(frames, seq)
		return ok && (hash == nil || bytes.Equal(f.hash, hash))
	}
	switch {
	case damage != nil:
		return damage.Error()
	case opts.MinSeq > 0 && !has(opts.MinSeq, opts.MinHash):
		return fmt.Sprintf("frame %d of the off-server copy is missing from the log or differs", opts.MinSeq)
	case anchor > 0 && !has(anchor, anchorHash):
		return fmt.Sprintf("frame %d of the database is not in the log", anchor)
	case mark > 0 && !has(mark, markHash):
		return fmt.Sprintf("frame %d, where the restored schema stops, is not in the log", mark)
	}
	for _, f := range frames {
		if f.kind == frameReset && f.seq > mark {
			return fmt.Sprintf("the log was lost once, before frame %d", f.seq)
		}
	}
	return ""
}

// makeAllPrivate takes away everything the log might have taken away.
func makeAllPrivate(ctx context.Context, tx pgx.Tx) error {
	for _, q := range []string{
		`UPDATE kb.share_links SET revoked_at = now() WHERE revoked_at IS NULL`,
		`UPDATE kb.documents SET is_public = false, indexable = false, hidden_from_ai = true`,
		`UPDATE kb.collections SET hidden_from_ai = true`,
		`UPDATE kb.chat_ai_snapshots SET hidden_from_ai = true`,
	} {
		if _, err := tx.Exec(ctx, q); err != nil {
			return fmt.Errorf("kb: replay: %w", err)
		}
	}
	return nil
}

// deleteGoneAccounts deletes the data of every account the present users
// table has deleted or being deleted.
func deleteGoneAccounts(ctx context.Context, tx pgx.Tx, tenantID string) (int, error) {
	rows, err := tx.Query(ctx, `
		SELECT DISTINCT o.owner_id FROM (
			SELECT owner_id FROM kb.documents UNION SELECT owner_id FROM kb.files UNION SELECT owner_id FROM kb.collections
		) o LEFT JOIN public.users u ON u.id = o.owner_id
		WHERE u.id IS NULL OR u.deletion_requested_at IS NOT NULL OR u.deleted_at IS NOT NULL ORDER BY 1`)
	if err != nil {
		return 0, fmt.Errorf("kb: replay: deleted accounts: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return 0, fmt.Errorf("kb: replay: deleted accounts: %w", err)
	}
	for _, id := range ids {
		if _, err := deleteAccountData(ctx, tx, tenantID, id); err != nil {
			return 0, err
		}
	}
	return len(ids), nil
}

// resetLog sets the present files aside (kept as evidence, never served)
// and starts a new chain after frame last.
func resetLog(ctx context.Context, l *privacyLog, last int64) (frame, error) {
	aside := filepath.Join(l.dir, fmt.Sprintf("damaged-%d", time.Now().UnixNano()))
	if err := os.Mkdir(aside, 0o700); err != nil {
		return frame{}, fmt.Errorf("kb: privacy log: %w", err)
	}
	names, err := segments(l.dir)
	if err != nil {
		return frame{}, fmt.Errorf("kb: privacy log: %w", err)
	}
	// The head file of a trimmed log belongs to the chain set aside.
	if _, err := os.Stat(filepath.Join(l.dir, headName)); err == nil {
		names = append(names, filepath.Join(l.dir, headName))
	}
	for _, n := range names {
		if err := os.Rename(n, filepath.Join(aside, filepath.Base(n))); err != nil {
			return frame{}, fmt.Errorf("kb: privacy log: %w", err)
		}
	}
	if err := syncDir(aside); err != nil {
		return frame{}, fmt.Errorf("kb: privacy log: %w", err)
	}
	return l.append(ctx, frameReset, last, last, nil, nil)
}

// openEvent decrypts the body of an event frame with the secret key in
// gnupgHome and checks that it belongs to this frame.
func openEvent(ctx context.Context, f frame, gnupgHome string) (Event, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, sealCommand, "--homedir", gnupgHome, "--batch", "--no-tty", "--quiet", "--decrypt")
	cmd.Stdin = bytes.NewReader(f.body)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	padded, err := cmd.Output()
	if err != nil {
		return Event{}, fmt.Errorf("%w: frame %d does not open with this key (another key, or damage): %s",
			ErrLogDamaged, f.seq, strings.TrimSpace(stderr.String()))
	}
	if len(padded) != sealedSize {
		return Event{}, fmt.Errorf("%w: frame %d holds %d bytes", ErrLogDamaged, f.seq, len(padded))
	}
	size := int(binary.BigEndian.Uint16(padded))
	if size > sealedSize-2 {
		return Event{}, fmt.Errorf("%w: frame %d is malformed", ErrLogDamaged, f.seq)
	}
	var sl sealed
	dec := json.NewDecoder(bytes.NewReader(padded[2 : 2+size]))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&sl); err != nil {
		return Event{}, fmt.Errorf("%w: frame %d: a newer server wrote it, or it is damaged: %w", ErrLogDamaged, f.seq, err)
	}
	if sl.Version != 1 || sl.Seq != f.seq || sl.Prev != hex.EncodeToString(f.prev) {
		return Event{}, fmt.Errorf("%w: frame %d holds the body of another frame", ErrLogDamaged, f.seq)
	}
	return sl.Event, nil
}

// applyEvent replays one event. Purges and account deletions destroy data,
// so they are replayed as they are only when they are known to have
// committed.
func applyEvent(ctx context.Context, tx pgx.Tx, tenantID string, ev Event, committed, usersKnown bool, rep *ReplayReport) error {
	run := func(sql string, args ...any) error {
		if _, err := tx.Exec(ctx, sql, args...); err != nil {
			return fmt.Errorf("kb: replay %s: %w", ev.Kind, err)
		}
		return nil
	}
	switch ev.Kind {
	case EventTrash:
		if err := run(`UPDATE kb.documents SET deleted_at = coalesce(deleted_at, to_timestamp($2)) WHERE id = $1`, ev.Doc, ev.At); err != nil {
			return err
		}
		if err := run(`UPDATE kb.share_links SET revoked_at = coalesce(revoked_at, to_timestamp($2)) WHERE document_id = $1`, ev.Doc, ev.At); err != nil {
			return err
		}
	case EventPurge:
		if !committed {
			// The owner was never told it was gone, so it may still be wanted.
			rep.Softened++
			if err := run(`UPDATE kb.documents SET is_public = false, indexable = false, hidden_from_ai = true WHERE id = $1`, ev.Doc); err != nil {
				return err
			}
			break
		}
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.documents WHERE id = $1)`, ev.Doc).Scan(&exists); err != nil {
			return fmt.Errorf("kb: replay purge: %w", err)
		}
		if exists {
			if err := deleteDocuments(ctx, tx, tenantID, []string{ev.Doc}); err != nil {
				return err
			}
		}
	case EventMoveDocument:
		// Into the collection when the restored copy has it, for the same
		// owner; otherwise the document is hidden from AI itself.
		var fits bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.collections c JOIN kb.documents d ON d.owner_id = c.owner_id
			WHERE c.id = $2::uuid AND d.id = $1::uuid)`, ev.Doc, ev.To).Scan(&fits); err != nil {
			return fmt.Errorf("kb: replay %s: %w", ev.Kind, err)
		}
		if fits {
			if err := run(`UPDATE kb.documents SET collection_id = $2::uuid WHERE id = $1::uuid`, ev.Doc, ev.To); err != nil {
				return err
			}
		} else if err := run(`UPDATE kb.documents SET hidden_from_ai = true WHERE id = $1::uuid`, ev.Doc); err != nil {
			return err
		}
	case EventMoveCollection:
		// Under the parent when the restored copy has it, for the same
		// owner and outside the collection's own subtree; otherwise the
		// collection is hidden from AI itself.
		var fits bool
		if err := tx.QueryRow(ctx, `
			WITH RECURSIVE up (id, parent_id) AS (
				SELECT id, parent_id FROM kb.collections WHERE id = $2::uuid
				UNION
				SELECT c.id, c.parent_id FROM kb.collections c JOIN up ON c.id = up.parent_id
			)
			SELECT EXISTS (SELECT 1 FROM kb.collections p JOIN kb.collections c ON c.id = $1::uuid
				WHERE p.id = $2::uuid AND p.owner_id = c.owner_id)
				AND NOT EXISTS (SELECT 1 FROM up WHERE id = $1::uuid)`, ev.Coll, ev.To).Scan(&fits); err != nil {
			return fmt.Errorf("kb: replay %s: %w", ev.Kind, err)
		}
		if fits {
			if err := run(`UPDATE kb.collections SET parent_id = $2::uuid WHERE id = $1::uuid`, ev.Coll, ev.To); err != nil {
				return err
			}
		} else if err := hideCollection(run, ev.Coll); err != nil {
			return err
		}
	case EventSharedEdit:
		// The restored text is older than what was shared last: it stops
		// being shared until its owner looks at it.
		if err := run(`UPDATE kb.documents d SET is_public = false, indexable = false WHERE d.id = $1::uuid
			AND coalesce((SELECT max(v.version) FROM kb.versions v WHERE v.document_id = d.id), 0) < $2`, ev.Doc, ev.Version); err != nil {
			return err
		}
		if err := run(`UPDATE kb.share_links l SET revoked_at = now() WHERE l.document_id = $1::uuid AND l.revoked_at IS NULL
			AND coalesce((SELECT max(v.version) FROM kb.versions v WHERE v.document_id = l.document_id), 0) < $2`, ev.Doc, ev.Version); err != nil {
			return err
		}
	case EventUnpublish:
		if err := run(`UPDATE kb.documents SET is_public = false, indexable = false WHERE id = $1::uuid`, ev.Doc); err != nil {
			return err
		}
		if err := run(`UPDATE kb.share_links SET revoked_at = coalesce(revoked_at, to_timestamp($2)) WHERE document_id = $1::uuid`, ev.Doc, ev.At); err != nil {
			return err
		}
	case EventNoIndex:
		if err := run(`UPDATE kb.documents SET indexable = false WHERE id = $1::uuid`, ev.Doc); err != nil {
			return err
		}
	case EventRevokeLinks:
		// A link made in the same second as the revoke goes too: replaying
		// may only make the copy more private.
		if err := run(`UPDATE kb.share_links SET revoked_at = coalesce(revoked_at, to_timestamp($2))
			WHERE document_id = $1::uuid AND created_at < to_timestamp($2 + 1)`, ev.Doc, ev.At); err != nil {
			return err
		}
	case EventHideDocument:
		if err := run(`UPDATE kb.documents SET hidden_from_ai = true WHERE id = $1::uuid`, ev.Doc); err != nil {
			return err
		}
	case EventHideCollection:
		if err := hideCollection(run, ev.Coll); err != nil {
			return err
		}
	case EventHideChat:
		// Kept even when the membership in the restored copy says shown:
		// the rule hides a document when either says hidden.
		if err := run(`INSERT INTO kb.chat_ai_snapshots (tenant_id, user_id, chat_id, hidden_from_ai, updated_at)
			SELECT $1, $2, $3, true, to_timestamp($4) WHERE EXISTS (SELECT 1 FROM public.users WHERE id = $2)
			ON CONFLICT (user_id, chat_id) DO UPDATE SET hidden_from_ai = true`, tenantID, ev.User, ev.Chat, ev.At); err != nil {
			return err
		}
	case EventMemoryUndo:
		if err := run(`UPDATE kb.documents d SET hidden_from_ai = true WHERE d.id = $1::uuid
			AND coalesce((SELECT max(v.version) FROM kb.versions v WHERE v.document_id = d.id), 0) < $2`, ev.Doc, ev.Version); err != nil {
			return err
		}
	case EventMemoryPause, EventMemorySensitiveOff:
		paused, sensitive := ev.Kind == EventMemoryPause, false
		if err := run(`INSERT INTO kb.memory_settings (user_id, paused, sensitive, updated_at)
			SELECT $1, $2, $3, to_timestamp($4) WHERE EXISTS (SELECT 1 FROM public.users WHERE id = $1)
			ON CONFLICT (user_id) DO UPDATE SET paused = kb.memory_settings.paused OR $2,
				sensitive = CASE WHEN $2 THEN kb.memory_settings.sensitive ELSE false END`, ev.User, paused, sensitive, ev.At); err != nil {
			return err
		}
	case EventDeleteAccount:
		var gone bool
		if err := tx.QueryRow(ctx, `SELECT NOT EXISTS (SELECT 1 FROM public.users
			WHERE id = $1 AND deletion_requested_at IS NULL AND deleted_at IS NULL)`, ev.User).Scan(&gone); err != nil {
			return fmt.Errorf("kb: replay %s: %w", ev.Kind, err)
		}
		switch {
		case gone || (committed && !usersKnown):
			if _, err := deleteAccountData(ctx, tx, tenantID, ev.User); err != nil {
				return err
			}
		case committed:
			rep.Closed = fmt.Sprintf("the log says account %d was deleted, the chat says it was not", ev.User)
		case !usersKnown:
			rep.Closed = fmt.Sprintf("whether account %d was deleted cannot be told", ev.User)
		}
		// Never committed and the account is there: the chat asks again.
	default:
		return fmt.Errorf("%w: unknown event %q: a newer server wrote it; nothing was changed", ErrLogDamaged, ev.Kind)
	}
	rep.Applied[ev.Kind]++
	return nil
}

// hideCollection hides collection id from AI, and every document that was
// in it, or under it, before people's collections were removed (migration
// 0022 keeps them in former_collections): an event logged about a
// collection that is gone still hides what it held.
func hideCollection(run func(sql string, args ...any) error, id string) error {
	if err := run(`UPDATE kb.collections SET hidden_from_ai = true WHERE id = $1::uuid`, id); err != nil {
		return err
	}
	return run(`UPDATE kb.documents SET hidden_from_ai = true
		WHERE former_collections @> jsonb_build_array(jsonb_build_object('id', $1::text))`, id)
}

// closedMark is the mark of a replay that left the knowledge base closed at
// the frame of hash h: it differs from every frame hash, so the marks
// differ until a replay opens it.
func closedMark(h []byte) []byte {
	sum := sha256.Sum256(append([]byte("kb privacy log closed\n"), h...))
	return sum[:]
}
