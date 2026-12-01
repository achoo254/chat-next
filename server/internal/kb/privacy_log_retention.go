package kb

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// Retention of the privacy log. A replay starts from the frame a restored
// copy of the database holds, so a frame is needed while some copy that can
// still be restored may hold an older one. The dumps of the database on the
// server are kept 14 days: whole old segments go once every copy younger
// than the retention is known to hold a later frame.
const (
	// DefaultLogKeepDays is the retention when KB_PRIVACY_LOG_KEEP_DAYS is
	// not set.
	DefaultLogKeepDays = 90
	// MinLogKeepDays is the retention of the database dumps; a shorter one
	// would leave a dump that no log can bring up to date.
	MinLogKeepDays = 14
	// headName is the file naming the last frame removed, so the rest of
	// the log is still checked as one chain.
	headName = "head"
)

type logHead struct {
	Seq  int64  `json:"seq"`
	Hash string `json:"hash"`
}

// readHead returns the frame the head file names as the end of what was
// removed (only seq and hash set), nil when nothing was removed.
func readHead(dir string) (*frame, error) {
	b, err := os.ReadFile(filepath.Join(dir, headName))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("kb: privacy log head: %w", err)
	}
	var h logHead
	var hash []byte
	err = json.Unmarshal(b, &h)
	if err == nil {
		hash, err = hex.DecodeString(h.Hash)
	}
	if err != nil || h.Seq < 1 || len(hash) != 32 {
		return nil, fmt.Errorf("%w: the head file is damaged", ErrLogDamaged)
	}
	return &frame{seq: h.Seq, hash: hash}, nil
}

type logSegment struct {
	path     string
	frames   []frame
	modified time.Time
}

// trimLog removes the oldest whole segments that no restorable copy of the
// database needs, and returns how many went. A segment goes only when
//   - a later segment, last written before now-keep, holds a frame
//     confirming an event past the segment's end: every copy made since
//     then holds that event, so it replays from after this segment;
//   - its frames all come before the frame both marks of the database name
//     (the live database replays nothing older, and keeps checking that
//     frame);
//   - it is not the last segment, which appends continue.
//
// Nothing goes while the log is damaged or torn, or the two marks differ (a
// restore waiting for its replay). The head file is written durably before
// any segment is removed; a crash in between leaves frames readLog skips.
func (l *privacyLog) trimLog(ctx context.Context, q rowQuerier, now time.Time) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.broken != nil || l.damaged != nil {
		return 0, nil
	}
	guard, err := os.OpenFile(filepath.Join(l.dir, "lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return 0, fmt.Errorf("kb: privacy log lock: %w", err)
	}
	defer func() { _ = guard.Close() }()
	if err := syscall.Flock(int(guard.Fd()), syscall.LOCK_EX); err != nil {
		return 0, fmt.Errorf("kb: privacy log lock: %w", err)
	}

	var anchor, mark int64
	var anchorHash, markHash []byte
	if err := q.QueryRow(ctx, `SELECT a.log_seq, a.log_hash, m.log_seq, m.log_hash FROM public.kb_anchor a, kb.log_mark m
		WHERE a.id = 1 AND m.id = 1`).Scan(&anchor, &anchorHash, &mark, &markHash); err != nil {
		return 0, fmt.Errorf("kb: read log marks: %w", err)
	}
	if anchor != mark || !bytes.Equal(anchorHash, markHash) {
		return 0, nil
	}
	if _, err := readLog(l.dir); err != nil {
		return 0, nil // damaged or torn: kept whole for whoever looks at it
	}
	names, err := segments(l.dir)
	if err != nil {
		return 0, fmt.Errorf("kb: privacy log: %w", err)
	}
	head, err := readHead(l.dir)
	if err != nil {
		return 0, nil
	}
	segs := make([]logSegment, 0, len(names))
	for _, name := range names {
		b, err := os.ReadFile(name)
		if err != nil {
			return 0, fmt.Errorf("kb: privacy log: %w", err)
		}
		info, err := os.Stat(name)
		if err != nil {
			return 0, fmt.Errorf("kb: privacy log: %w", err)
		}
		fs, _, _ := parseFrames(b)
		if head != nil {
			kept := fs[:0]
			for _, f := range fs {
				if f.seq > head.seq || f.kind == frameReset {
					kept = append(kept, f)
				}
			}
			fs = kept
		}
		segs = append(segs, logSegment{path: name, frames: fs, modified: info.ModTime()})
	}

	cutoff := now.Add(-l.keep)
	// confirmedBefore[i] is the latest event confirmed by a frame of a
	// segment after i that was last written before the cutoff.
	confirmedBefore := make([]int64, len(segs))
	var confirmed int64
	for i := len(segs) - 1; i >= 0; i-- {
		confirmedBefore[i] = confirmed
		if segs[i].modified.Before(cutoff) {
			for _, f := range segs[i].frames {
				confirmed = max(confirmed, f.base)
			}
		}
	}
	remove := 0
	var last frame
	for i := 0; i < len(segs)-1; i++ {
		fs := segs[i].frames
		if len(fs) == 0 {
			remove = i + 1 // already skipped up to the head
			continue
		}
		end := fs[len(fs)-1]
		if end.seq >= anchor || end.seq >= confirmedBefore[i] {
			break
		}
		remove, last = i+1, end
	}
	if remove == 0 {
		return 0, nil
	}
	if last.seq > 0 {
		body, err := json.Marshal(logHead{Seq: last.seq, Hash: hex.EncodeToString(last.hash)})
		if err != nil {
			return 0, fmt.Errorf("kb: privacy log head: %w", err)
		}
		if err := replaceFile(filepath.Join(l.dir, headName), body); err != nil {
			return 0, fmt.Errorf("kb: privacy log head: %w", err)
		}
	}
	for _, seg := range segs[:remove] {
		if err := os.Remove(seg.path); err != nil {
			return 0, fmt.Errorf("kb: privacy log: %w", err)
		}
	}
	if err := syncDir(l.dir); err != nil {
		return remove, fmt.Errorf("kb: privacy log: %w", err)
	}
	return remove, nil
}

// trimPrivacyLog runs trimLog on the service's log, when it has one.
func (s *Service) trimPrivacyLog(ctx context.Context) (int, error) {
	if s.log == nil {
		return 0, nil
	}
	return s.log.trimLog(ctx, s.pool, s.now())
}
