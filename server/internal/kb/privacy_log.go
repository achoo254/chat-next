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
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

// The privacy log (ADR 0035) records every change that takes something away
// from others: a document goes to the trash or for good, a collection
// hidden from AI, a new text of a shared document, an account
// deletion. It lives outside the
// database, in append-only files of frames:
//
//	magic(4) kind(1) seq(8) base(8) prev(32) key(8) size(4) body(size) hash(32)
//
// seq numbers every frame; prev is the hash of the frame before (zero for the
// first of a chain); hash is the SHA-256 of everything before it in the
// frame. key is the first 8 bytes of the SHA-256 of the OpenPGP public key
// file the body is encrypted for: the server holds no other key. base is the
// last event frame whose transaction the database had committed when the
// frame was written: an event that no later base (or anchor) names never
// took effect, and nobody was told it did.
//
// An event frame is written and made durable inside the transaction of its
// change, after the change and before the commit; the commit frame follows
// the commit. public.kb_anchor and kb.log_mark hold the last event frame the
// database holds, locked from before the append to the commit, so the order
// of the log is the order of the commits and every snapshot of the database
// holds a prefix of it.
const (
	frameMagic      = "KBP1"
	frameHeaderSize = 4 + 1 + 8 + 8 + 32 + 8 + 4
	frameMaxBody    = 8 << 10
	// sealedSize is the plain text of every event, padded: neither the
	// kind nor the target shows in the size of the body.
	sealedSize = 512

	frameEvent  byte = 1
	frameCommit byte = 2 // base names an event whose transaction committed
	frameReset  byte = 3 // a new chain after a loss, past every number used
)

// segmentFrames bounds a file; each append reads the last file again
// (tests make it small to get many files).
var segmentFrames = 256

// Event kinds. Only changes that take something away are logged: replaying
// one on an older copy can only make it more private.
const (
	// EventTrash: the document went to the trash at At (its live share
	// links stop with it).
	EventTrash = "trash"
	// EventPurge: the document and everything of it was deleted for good.
	EventPurge = "purge"
	// EventMoveDocument: the document went into collection To (or the top
	// level), which is or sits under a collection hidden from AI. Written
	// only while people made collections (before ADR 0044); still replayed.
	EventMoveDocument = "move-document"
	// EventMoveCollection: the collection went under To, which is or sits
	// under a collection hidden from AI. Written only while people made
	// collections (before ADR 0044); still replayed.
	EventMoveCollection = "move-collection"
	// EventDeleteAccount: every document, file and collection of the
	// account was deleted.
	EventDeleteAccount = "delete-account"
	// EventSharedEdit: a document that others could read (public, or with
	// a live share link) got version Version. A restored copy whose text
	// is older stops being shared, so text taken out is not shown again.
	EventSharedEdit = "shared-edit"
	// EventHideDocument: the document was hidden from AI.
	EventHideDocument = "hide-document"
	// EventHideCollection: the collection (and all under it) was hidden
	// from AI.
	EventHideCollection = "hide-collection"
	// EventHideChat: User hid chat Chat, which documents were saved from,
	// from AI (or the chat went while hidden).
	EventHideChat = "hide-chat"
	// EventMemoryUndo: a fact AI remembered was taken back out of memory
	// topic Doc, which got version Version. A restored copy whose text is
	// older may still hold the fact: the topic is hidden from AI.
	EventMemoryUndo = "memory-undo"
	// EventMemoryPause: User paused their memory; AI neither writes nor
	// reads it.
	EventMemoryPause = "memory-pause"
	// EventMemorySensitiveOff: User stopped AI from keeping and reading
	// sensitive memory topics.
	EventMemorySensitiveOff = "memory-sensitive-off"
	// EventUnpublish: the document stopped being public at At, and its
	// share links stopped with it.
	EventUnpublish = "unpublish"
	// EventRevokeLinks: the share links the document had at At stopped
	// (revoked, or replaced by a new one).
	EventRevokeLinks = "revoke-links"
	// EventNoIndex: the public document stopped being listed by search
	// engines.
	EventNoIndex = "no-index"
)

// Event is the least that replays a change: ids, its kind and its time,
// never content.
type Event struct {
	Kind string `json:"k"`
	Doc  string `json:"d,omitempty"`
	Coll string `json:"c,omitempty"`
	To   string `json:"to,omitempty"`
	User int64  `json:"u,omitempty"`
	Chat int64  `json:"ch,omitempty"`
	// Version is the version a shared edit wrote.
	Version int   `json:"n,omitempty"`
	At      int64 `json:"t"`
}

// sealed is the plain text of an event body. seq and prev bind it to its
// frame: a body copied into another frame does not open there.
type sealed struct {
	Version int    `json:"v"`
	Seq     int64  `json:"seq"`
	Prev    string `json:"prev"`
	Event   Event  `json:"e"`
}

// ErrLogDamaged says the privacy log cannot be trusted or extended; it
// wraps ErrClosed, so the knowledge base stays closed.
var ErrLogDamaged = fmt.Errorf("%w: the privacy log is damaged or incomplete", ErrClosed)

// errTorn alone is what a crash in the middle of an append leaves.
var errTorn = errors.New("kb: torn end of the privacy log")

type frame struct {
	kind      byte
	seq, base int64
	prev      []byte
	key       []byte
	body      []byte
	hash      []byte
}

// LogConfig locates the privacy log: Dir (absolute, outside the release,
// the media and any database restore) and Recipient, the OpenPGP public key
// file the events are encrypted for. Its secret key is never on the server.
// KeepDays is how long whole old segments are kept (trimLog); 0 is
// DefaultLogKeepDays, and less than MinLogKeepDays is refused.
type LogConfig struct {
	Dir       string
	Recipient string
	KeepDays  int
}

// privacyLog appends to the log. It holds only the public key.
type privacyLog struct {
	dir       string
	recipient string
	keyID     []byte
	gnupgHome string
	// keep is how long old segments stay (trimLog).
	keep time.Duration

	mu sync.Mutex
	// broken is a failed write or fsync: what is on the disk is unknown,
	// and nothing more is appended until the process starts again.
	broken error
	// damaged is set when the log does not hold what the database depends
	// on: the knowledge base stays closed.
	damaged error
	// confirmed is the last event this process knows was committed: a
	// database whose anchor is older was restored over the log.
	confirmed int64
}

// sealCommand is the program that encrypts (tests replace it to fail).
var sealCommand = "gpg"

func openPrivacyLog(cfg LogConfig) (*privacyLog, error) {
	if !filepath.IsAbs(cfg.Dir) || filepath.Clean(cfg.Dir) != cfg.Dir {
		return nil, errors.New("kb: the privacy log directory must be a clean absolute path")
	}
	if !filepath.IsAbs(cfg.Recipient) {
		return nil, errors.New("kb: the privacy log recipient must be an absolute path")
	}
	keepDays := cfg.KeepDays
	if keepDays == 0 {
		keepDays = DefaultLogKeepDays
	}
	if keepDays < MinLogKeepDays {
		return nil, fmt.Errorf("kb: the privacy log must be kept at least %d days (the database dumps are), not %d", MinLogKeepDays, keepDays)
	}
	key, err := os.ReadFile(cfg.Recipient)
	if err != nil {
		return nil, fmt.Errorf("kb: privacy log recipient: %w", err)
	}
	if bytes.Contains(key, []byte("PRIVATE KEY")) {
		return nil, errors.New("kb: the privacy log recipient holds a secret key: give the public key")
	}
	if err := os.MkdirAll(cfg.Dir, 0o700); err != nil {
		return nil, fmt.Errorf("kb: privacy log directory: %w", err)
	}
	home := filepath.Join(cfg.Dir, "gnupg")
	if err := os.MkdirAll(home, 0o700); err != nil {
		return nil, fmt.Errorf("kb: privacy log directory: %w", err)
	}
	sum := sha256.Sum256(key)
	l := &privacyLog{dir: cfg.Dir, recipient: cfg.Recipient, keyID: sum[:8], gnupgHome: home, keep: time.Duration(keepDays) * day}
	// Encrypting once now turns a key gpg cannot use into a start error
	// instead of a refused deletion later.
	if _, err := l.seal(context.Background(), make([]byte, sealedSize)); err != nil {
		return nil, err
	}
	return l, nil
}

// seal encrypts plain for the recipient with gpg.
func (l *privacyLog) seal(ctx context.Context, plain []byte) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, sealCommand, "--homedir", l.gnupgHome, "--batch", "--no-tty", "--quiet",
		"--trust-model", "always", "--compress-algo", "none", "--cipher-algo", "AES256",
		"--recipient-file", l.recipient, "--encrypt", "--output", "-")
	cmd.Stdin = bytes.NewReader(plain)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("kb: privacy log: encryption failed: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	if len(out) == 0 || len(out) > frameMaxBody {
		return nil, fmt.Errorf("kb: privacy log: encryption gave %d bytes", len(out))
	}
	return out, nil
}

func segmentName(first int64) string { return fmt.Sprintf("%016d.log", first) }

func segments(dir string) ([]string, error) {
	names, err := filepath.Glob(filepath.Join(dir, "*.log"))
	sort.Strings(names)
	return names, err
}

// parseFrames reads the whole frames of b. good is how many bytes they
// take; torn reports bytes after them that are no frame.
func parseFrames(b []byte) (frames []frame, good int, torn bool) {
	for good < len(b) {
		rest := b[good:]
		if len(rest) < frameHeaderSize || string(rest[:4]) != frameMagic {
			return frames, good, true
		}
		size := int(binary.BigEndian.Uint32(rest[frameHeaderSize-4 : frameHeaderSize]))
		if size > frameMaxBody || len(rest) < frameHeaderSize+size+sha256.Size {
			return frames, good, true
		}
		end := frameHeaderSize + size
		sum := sha256.Sum256(rest[:end])
		if !bytes.Equal(sum[:], rest[end:end+sha256.Size]) {
			return frames, good, true
		}
		frames = append(frames, frame{
			kind: rest[4], seq: int64(binary.BigEndian.Uint64(rest[5:13])), base: int64(binary.BigEndian.Uint64(rest[13:21])),
			prev: bytes.Clone(rest[21:53]), key: bytes.Clone(rest[53:61]), body: bytes.Clone(rest[frameHeaderSize:end]),
			hash: bytes.Clone(sum[:]),
		})
		good += end + sha256.Size
	}
	return frames, good, false
}

// readLog returns every frame of dir in order. The error wraps
// ErrLogDamaged when they do not form chains to the end (a reset frame
// starts a new one), and is errTorn alone when only the end of the last
// file is torn.
//
// Once old segments were removed (trimLog), the head file names the last
// frame removed: the frames that remain must follow it, and a frame up to it
// that a crash left in place is skipped once its hash agrees.
func readLog(dir string) ([]frame, error) {
	names, err := segments(dir)
	if err != nil {
		return nil, fmt.Errorf("kb: privacy log: %w", err)
	}
	head, err := readHead(dir)
	if err != nil {
		return nil, err
	}
	var frames []frame
	var gap error
	for i, name := range names {
		b, err := os.ReadFile(name)
		if err != nil {
			return frames, fmt.Errorf("kb: privacy log: %w", err)
		}
		fs, good, torn := parseFrames(b)
		if torn && i != len(names)-1 {
			gap = fmt.Errorf("%w: %s is damaged at byte %d", ErrLogDamaged, filepath.Base(name), good)
		}
		if len(fs) == 0 && i != len(names)-1 {
			gap = fmt.Errorf("%w: %s holds no frame", ErrLogDamaged, filepath.Base(name))
		}
		for _, f := range fs {
			if head != nil && f.seq <= head.seq && f.kind != frameReset && len(frames) == 0 {
				if f.seq == head.seq && !bytes.Equal(f.hash, head.hash) && gap == nil {
					gap = fmt.Errorf("%w: frame %d differs from the one the head file names", ErrLogDamaged, f.seq)
				}
				continue
			}
			last := head
			if len(frames) > 0 {
				last = &frames[len(frames)-1]
			}
			if err := follows(last, f); err != nil && gap == nil {
				gap = err
			}
			frames = append(frames, f)
		}
		if torn && i == len(names)-1 && gap == nil {
			gap = fmt.Errorf("%w: %s ends in %d bytes that are no frame", errTorn, filepath.Base(name), len(b)-good)
		}
	}
	return frames, gap
}

// follows checks that f continues the chain after last (nil: f starts the
// log).
func follows(last *frame, f frame) error {
	if f.kind == frameReset {
		if last != nil && f.seq <= last.seq {
			return fmt.Errorf("%w: reset frame %d does not come after frame %d", ErrLogDamaged, f.seq, last.seq)
		}
		if !bytes.Equal(f.prev, make([]byte, sha256.Size)) {
			return fmt.Errorf("%w: reset frame %d names a frame before it", ErrLogDamaged, f.seq)
		}
		return nil
	}
	if last == nil {
		if f.seq != 1 || !bytes.Equal(f.prev, make([]byte, sha256.Size)) {
			return fmt.Errorf("%w: the log starts at frame %d", ErrLogDamaged, f.seq)
		}
		return nil
	}
	if f.seq != last.seq+1 || !bytes.Equal(f.prev, last.hash) {
		return fmt.Errorf("%w: frame %d does not follow frame %d", ErrLogDamaged, f.seq, last.seq)
	}
	return nil
}

// confirmedIn is the last event the frames say was committed.
func confirmedIn(frames []frame) int64 {
	var last int64
	for _, f := range frames {
		last = max(last, f.base)
	}
	return last
}

func findFrame(frames []frame, seq int64) (frame, bool) {
	for _, f := range frames {
		if f.seq == seq {
			return f, true
		}
	}
	return frame{}, false
}

// append writes one frame and makes it durable. floor and floorHash are the
// last frame the database depends on: the log may never end before it.
// Event frames carry ev, encrypted.
func (l *privacyLog) append(ctx context.Context, kind byte, base, floor int64, floorHash []byte, ev *Event) (frame, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.broken != nil {
		return frame{}, fmt.Errorf("%w: privacy log writes are refused until restart: %w", ErrClosed, l.broken)
	}
	if l.damaged != nil && kind != frameReset {
		return frame{}, l.damaged
	}
	guard, err := os.OpenFile(filepath.Join(l.dir, "lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return frame{}, fmt.Errorf("kb: privacy log lock: %w", err)
	}
	defer func() { _ = guard.Close() }()
	if err := syscall.Flock(int(guard.Fd()), syscall.LOCK_EX); err != nil {
		return frame{}, fmt.Errorf("kb: privacy log lock: %w", err)
	}
	// Another process may have appended: read the end again every time.
	last, path, count, err := l.end(floor)
	if err != nil {
		return frame{}, err
	}
	if kind != frameReset && (last.seq < floor || (last.seq == floor && floor > 0 && !bytes.Equal(last.hash, floorHash))) {
		return frame{}, fmt.Errorf("%w: it ends at frame %d, the database depends on frame %d", ErrLogDamaged, last.seq, floor)
	}
	if kind == frameEvent && base < last.base {
		return frame{}, fmt.Errorf("%w: the database (frame %d) is older than the privacy log (frame %d); apply the log", ErrClosed, base, last.base)
	}
	f := frame{kind: kind, seq: last.seq + 1, base: max(base, last.base), prev: last.hash, key: l.keyID}
	if kind == frameReset {
		f.seq, f.base, f.prev = max(last.seq, floor)+1, base, make([]byte, sha256.Size)
	}
	var header bytes.Buffer
	header.WriteString(frameMagic)
	header.WriteByte(kind)
	_ = binary.Write(&header, binary.BigEndian, f.seq)
	_ = binary.Write(&header, binary.BigEndian, f.base)
	header.Write(f.prev)
	header.Write(f.key)
	if ev != nil {
		plain, err := json.Marshal(sealed{Version: 1, Seq: f.seq, Prev: hex.EncodeToString(f.prev), Event: *ev})
		if err != nil {
			return frame{}, fmt.Errorf("kb: privacy log: %w", err)
		}
		if len(plain) > sealedSize-2 {
			return frame{}, fmt.Errorf("kb: privacy log: event of %d bytes is too long", len(plain))
		}
		padded := make([]byte, sealedSize)
		binary.BigEndian.PutUint16(padded, uint16(len(plain)))
		copy(padded[2:], plain)
		if f.body, err = l.seal(ctx, padded); err != nil {
			return frame{}, err
		}
	}
	_ = binary.Write(&header, binary.BigEndian, uint32(len(f.body)))
	header.Write(f.body)
	sum := sha256.Sum256(header.Bytes())
	header.Write(sum[:])
	f.hash = sum[:]

	if path == "" || count >= segmentFrames || kind == frameReset {
		path, count = filepath.Join(l.dir, segmentName(f.seq)), 0
	}
	// The first frame of a file, not its creation, makes the name durable:
	// a process that created the file may have died before that.
	if err := writeFrame(path, count == 0, header.Bytes()); err != nil {
		// Never retried: after a failed fsync the system may call the same
		// bytes clean although they are not on the disk.
		l.broken = err
		return frame{}, fmt.Errorf("%w: privacy log write failed: %w", ErrClosed, err)
	}
	if kind != frameEvent {
		l.confirmed = max(l.confirmed, f.base)
	}
	return f, nil
}

// end returns the last frame, the last file and how many frames it holds.
// A torn end, which a crash in the middle of an append leaves and nobody
// was told about, is cut off; a lost frame that the database depends on
// (past floor) is damage.
func (l *privacyLog) end(floor int64) (last frame, path string, count int, err error) {
	last.hash = make([]byte, sha256.Size)
	names, err := segments(l.dir)
	if err != nil {
		return last, "", 0, fmt.Errorf("kb: privacy log: %w", err)
	}
	if len(names) == 0 {
		return last, "", 0, nil
	}
	path = names[len(names)-1]
	b, err := os.ReadFile(path)
	if err != nil {
		return last, "", 0, fmt.Errorf("kb: privacy log: %w", err)
	}
	fs, good, torn := parseFrames(b)
	switch {
	case len(fs) > 0:
		last = fs[len(fs)-1]
	case len(names) > 1:
		pb, err := os.ReadFile(names[len(names)-2])
		if err != nil {
			return last, "", 0, fmt.Errorf("kb: privacy log: %w", err)
		}
		pf, _, ptorn := parseFrames(pb)
		if ptorn || len(pf) == 0 {
			return last, "", 0, fmt.Errorf("%w: %s is damaged", ErrLogDamaged, filepath.Base(names[len(names)-2]))
		}
		last = pf[len(pf)-1]
	}
	if torn {
		if last.seq < floor {
			return last, "", 0, fmt.Errorf("%w: it ends at frame %d, the database depends on frame %d", ErrLogDamaged, last.seq, floor)
		}
		if err := truncateDurably(path, int64(good)); err != nil {
			l.broken = err
			return last, "", 0, fmt.Errorf("%w: privacy log repair failed: %w", ErrClosed, err)
		}
	}
	return last, path, len(fs), nil
}

func truncateDurably(path string, size int64) error {
	f, err := os.OpenFile(path, os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	return errors.Join(f.Truncate(size), syncFile(f, "log-truncate"), f.Close())
}

func writeFrame(path string, first bool, data []byte) error {
	out, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	if err := step("log-write"); err != nil {
		_ = out.Close()
		return err
	}
	if _, err := out.Write(data); err != nil {
		_ = out.Close()
		return err
	}
	if err := syncFile(out, "log-fsync"); err != nil {
		_ = out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	if first {
		return syncDir(filepath.Dir(path))
	}
	return nil
}

// reconcile runs once at start, before anything is served: it checks that
// the log holds the frame the database depends on, confirms in the log the
// last event the database committed (a crash may have left that out), and
// learns the last confirmed event. A log that cannot be trusted keeps the
// knowledge base closed (damaged) instead of failing the start.
func (l *privacyLog) reconcile(ctx context.Context, q rowQuerier) error {
	frames, err := readLog(l.dir)
	if err != nil && !errors.Is(err, errTorn) {
		l.setDamaged(err)
		return err
	}
	var seq int64
	var hash []byte
	if err := q.QueryRow(ctx, `SELECT log_seq, log_hash FROM public.kb_anchor WHERE id = 1`).Scan(&seq, &hash); err != nil {
		return fmt.Errorf("kb: read anchor: %w", err)
	}
	if seq > 0 {
		f, ok := findFrame(frames, seq)
		if !ok || !bytes.Equal(f.hash, hash) {
			err := fmt.Errorf("%w: frame %d, which the database depends on, is not in the log", ErrLogDamaged, seq)
			l.setDamaged(err)
			return err
		}
	}
	done := confirmedIn(frames)
	l.mu.Lock()
	l.confirmed = max(l.confirmed, done)
	l.mu.Unlock()
	if seq > done {
		if _, err := l.append(ctx, frameCommit, seq, seq, hash, nil); err != nil {
			return err
		}
	}
	return nil
}

func (l *privacyLog) setDamaged(err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.damaged = err
}

// health returns the last confirmed event, and why the log keeps the
// knowledge base closed (nil: it does not).
func (l *privacyLog) health() (int64, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.confirmed, l.damaged
}
