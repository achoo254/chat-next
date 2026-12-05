// Package kb is the knowledge base inside the chat server (ADR 0035):
// documents, their versions, collections, tags, pins and [[ ]] links, in
// schema kb of the chat database.
//
// One place decides access. Every query on a kb table is in this package
// (guard_test.go fails otherwise), and every read and write goes through the
// gates of gate.go:
//
//   - The switch (switch.go) decides whether the chat serves or accepts the
//     knowledge base at all. A write checks it inside its transaction under
//     a shared advisory lock, so no write commits after a change of the
//     switch returns.
//   - Only the owner of a document reads it until it is public; nobody else
//     writes it. There is no operator exception: an operator of the chat
//     reads and writes exactly what any other user does.
//   - A document in the trash, or of an account being deleted, is invisible
//     to everyone else; a viewer whose account is being deleted gets nothing.
//
// The package runs only when KB_ENABLED is set; its migrations (Migrate) use
// their own version table, kb.goose_db_version.
package kb

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Errors of the knowledge base, besides ErrClosed (switch.go).
var (
	// ErrNotFound: no such document (or collection, or version) that the
	// viewer may read. It never tells "exists but not yours" apart.
	ErrNotFound = errors.New("kb: not found")
	// ErrForbidden: the viewer may read it but not change it, or the
	// viewer's account cannot use the knowledge base (a guest for a write,
	// an account being deleted).
	ErrForbidden = errors.New("kb: forbidden")
	// ErrConflict: the change was made from an older version; see
	// ConflictError.
	ErrConflict = errors.New("kb: conflict")
	// ErrOpReused: the operation id was used before for another request.
	ErrOpReused = errors.New("kb: operation id reused for another request")
	// ErrInvalid: a field out of its bounds; the message says which.
	ErrInvalid = errors.New("kb: invalid")
)

// ConflictError reports a stale base version: nothing was written, and
// Current is the version to start again from.
type ConflictError struct {
	Current int
}

func (e *ConflictError) Error() string {
	return fmt.Sprintf("kb: conflict: the document is at version %d", e.Current)
}

// Is makes errors.Is(err, ErrConflict) true.
func (e *ConflictError) Is(target error) bool { return target == ErrConflict }

func invalid(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalid, fmt.Sprintf(format, args...))
}

// Viewer is who reads or writes: a user of the chat (UserID), or a guest
// (UserID 0) who may only read public documents.
type Viewer struct {
	UserID int64
}

// Guest is a viewer who is not signed in.
var Guest = Viewer{}

func (v Viewer) guest() bool { return v.UserID <= 0 }

// Service is the knowledge base of one tenant.
type Service struct {
	pool      *pgxpool.Pool
	tenantID  string
	statePath string
	now       func() time.Time
	// files is the object storage of stored files (EnableFiles); nil
	// while it is not configured.
	files *fileStore
	// log is the privacy log (EnablePrivacyLog); nil refuses every change
	// that must be logged.
	log *privacyLog
	// extract is the text extraction of stored files (EnableExtraction);
	// nil keeps files without their text.
	extract *extractor
	// intel seals the security news texts and pushes hot news
	// (EnableIntel); nil keeps no news.
	intel *intelConfig
	// arch seals the architecture news texts (EnableArch); nil keeps no
	// architecture news.
	arch *archConfig
	// archJoiner joins and leaves the Telegram channels of the architecture
	// sources (SetArchJoiner); nil does nothing.
	archJoiner ArchJoiner
}

// New returns the knowledge base of tenantID, gated by the switch in the
// state file statePath (an absolute path outside the database).
func New(pool *pgxpool.Pool, tenantID, statePath string) (*Service, error) {
	if pool == nil {
		return nil, errors.New("kb: no database pool")
	}
	if tenantID == "" {
		return nil, errors.New("kb: no tenant")
	}
	if !filepath.IsAbs(statePath) {
		return nil, errors.New("kb: the state file path must be absolute")
	}
	return &Service{pool: pool, tenantID: tenantID, statePath: statePath, now: time.Now}, nil
}

// newUUID returns a random (version 4) UUID.
func newUUID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b) // crypto/rand.Read never fails
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b)
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// canonicalUUID returns id in lower case, or false when it is no UUID.
func canonicalUUID(id string) (string, bool) {
	id = strings.ToLower(strings.TrimSpace(id))
	return id, uuidPattern.MatchString(id)
}
