package kb

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// The architecture sources (ADR 0042): the Telegram channels and open
// network feeds the owner's tunelo machine reads for news about software
// architecture and solutions, apart from the intelligence sources. The
// owner chooses one machine to read them (kb.arch_settings, its own choice,
// apart from the intelligence reader); only that machine reads, reports and
// hands candidates, decisions and news over (ErrArchNotReader for any other).
//
// A source is a candidate the machine's scout found, then on trial once the
// Advisor (or the owner) approved it, then active once kept after its trial;
// rejected and dropped ones stay listed so the scout never brings them
// again. The Advisor decides on the machine (arch_decide.go); the owner's
// decision always wins and the Advisor never reverses it. Nothing here holds
// a message: references, titles, counts, positions and short reasons.

// Bounds of the architecture sources.
const (
	// ArchKeywordsMax is the most seed keywords of the source scout.
	ArchKeywordsMax = 30
	// ArchCandidatesPerDay is the most candidates the scout adds per owner
	// and day (Vietnam time).
	ArchCandidatesPerDay = 10
	// ArchJoinsPerDay is the most channels joined per owner and day.
	ArchJoinsPerDay = 5
	// ArchAskAgainAfter is how long a candidate the Advisor put off waits.
	ArchAskAgainAfter = 7 * 24 * time.Hour
	// ArchBatchMax is the most entries of one machine call.
	ArchBatchMax = 50

	archKeywordMaxRunes = 60
	archRefMaxRunes     = 200
	archTitleMaxRunes   = 120
	archReasonMaxRunes  = 200
	archCursorMaxRunes  = 200
	archCountAddMax     = 100_000
)

// The kinds of a source.
const (
	ArchKindTelegram     = "telegram"
	ArchKindRSS          = "rss"
	ArchKindHNQuery      = "hn_query"
	ArchKindGitHubRepo   = "github_repo"
	ArchKindBlueskyActor = "bluesky_actor"
	ArchKindRedditSub    = "reddit_sub"
)

// The states of a source.
const (
	ArchCandidate = "candidate"
	ArchTrial     = "trial"
	ArchActive    = "active"
	ArchRejected  = "rejected"
	ArchDropped   = "dropped"
)

// The read states of a source: as the reader reports them, or waiting_join
// while a Telegram channel waits to be joined.
const (
	ArchReadOK          = "ok"
	ArchReadHidden      = "hidden"
	ArchReadNoAI        = "no_ai"
	ArchReadError       = "error"
	ArchReadWaitingJoin = "waiting_join"
)

// Who decided of a source.
const (
	ArchByAdvisor = "advisor"
	ArchByOwner   = "owner"
)

// Where a source came from.
const (
	ArchOriginScout = "scout"
	ArchOriginOwner = "owner"
)

// ErrArchNotReader refuses a call from a machine that is not the owner's
// chosen reader of the architecture sources: it must stop reading.
var ErrArchNotReader = errors.New("kb: this machine is not the chosen reader of the architecture sources")

var (
	archTelegramRef = regexp.MustCompile(`^[a-z][a-z0-9_]{3,31}$`)
	archGitHubRef   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,38}/[a-z0-9._-]{1,100}$`)
	archRedditRef   = regexp.MustCompile(`^[a-z0-9][a-z0-9_]{1,20}$`)
	archBlueskyRef  = regexp.MustCompile(`^[a-z0-9.-]{3,200}$`)
)

// ArchReaderMachine is the machine chosen to read the architecture sources.
type ArchReaderMachine = IntelReaderMachine

// ArchSource is one source as the owner sees it.
type ArchSource struct {
	ID     int64  `json:"id"`
	Kind   string `json:"kind"`
	Ref    string `json:"ref"`
	Title  string `json:"title"`
	Origin string `json:"origin"`
	// ChatID is the chat in Chat once the channel was joined.
	ChatID          *int64     `json:"chat_id"`
	JoinedByFeature bool       `json:"joined_by_feature"`
	State           string     `json:"state"`
	Cursor          *string    `json:"cursor"`
	Seen            int        `json:"seen"`
	Kept            int        `json:"kept"`
	TrialSince      *time.Time `json:"trial_since"`
	Score           *int       `json:"score"`
	SampleReason    string     `json:"sample_reason"`
	// DecidedBy is "" while nobody decided.
	DecidedBy       string     `json:"decided_by"`
	DecisionP       *int       `json:"decision_p"`
	DecisionReason  string     `json:"decision_reason"`
	DecidedAt       *time.Time `json:"decided_at"`
	AskCount        int        `json:"ask_count"`
	NextAskAt       *time.Time `json:"next_ask_at"`
	ReadState       string     `json:"read_state"`
	Error           string     `json:"error,omitempty"`
	JoinRequestedAt *time.Time `json:"join_requested_at"`
	// HiddenFromAI: the source's chat is in Chat and the owner hides it from
	// AI now (or left it), so nothing of it is read.
	HiddenFromAI bool       `json:"hidden_from_ai"`
	ReadAt       *time.Time `json:"read_at"`
	CreatedAt    time.Time  `json:"created_at"`
}

// ArchSourceList is the owner's sources, keywords and reader.
type ArchSourceList struct {
	// Reader is nil while no machine is chosen.
	Reader *ArchReaderMachine `json:"reader"`
	// IntelReader is the machine reading the intelligence sources, which
	// the web suggests as the reader; nil while none is chosen.
	IntelReader *IntelReaderMachine `json:"intel_reader"`
	Keywords    []string            `json:"keywords"`
	Sources     []ArchSource        `json:"sources"`
}

// ArchSourceInput names a source: its kind, reference and title.
type ArchSourceInput struct {
	Kind  string `json:"kind"`
	Ref   string `json:"ref"`
	Title string `json:"title"`
}

// cleanArchLine cleans a short machine-given line: control characters as
// spaces, trimmed, cut to maxRunes characters.
func cleanArchLine(field, raw string, maxRunes int) (string, error) {
	if !utf8.ValidString(raw) {
		return "", invalid("%s must be valid UTF-8", field)
	}
	t := strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, raw))
	if utf8.RuneCountInString(t) > maxRunes {
		t = strings.TrimSpace(string([]rune(t)[:maxRunes]))
	}
	return t, nil
}

// archRef normalizes the reference of a source of kind, so the same source
// written two ways is one row.
func archRef(kind, raw string) (string, error) {
	ref := strings.TrimSpace(raw)
	if !utf8.ValidString(ref) || strings.IndexFunc(ref, unicode.IsControl) >= 0 {
		return "", invalid("ref must be valid text without control characters")
	}
	var ok bool
	switch kind {
	case ArchKindTelegram:
		ref = strings.ToLower(strings.TrimPrefix(ref, "@"))
		ok = archTelegramRef.MatchString(ref)
	case ArchKindRSS:
		u, err := url.Parse(ref)
		ok = err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Hostname() != "" && u.User == nil
	case ArchKindHNQuery:
		ok = ref != ""
	case ArchKindGitHubRepo:
		ref = strings.ToLower(ref)
		ok = archGitHubRef.MatchString(ref)
	case ArchKindBlueskyActor:
		ref = strings.ToLower(strings.TrimPrefix(ref, "@"))
		ok = archBlueskyRef.MatchString(ref)
	case ArchKindRedditSub:
		ref = strings.ToLower(strings.TrimPrefix(ref, "r/"))
		ok = archRedditRef.MatchString(ref)
	default:
		return "", invalid("kind must be telegram, rss, hn_query, github_repo, bluesky_actor or reddit_sub")
	}
	if !ok || utf8.RuneCountInString(ref) > archRefMaxRunes {
		return "", invalid("ref is not a valid %s reference", kind)
	}
	return ref, nil
}

func (in *ArchSourceInput) check() error {
	var err error
	if in.Ref, err = archRef(in.Kind, in.Ref); err != nil {
		return err
	}
	in.Title, err = cleanArchLine("title", in.Title, archTitleMaxRunes)
	return err
}

// archKeywords cleans the seed keywords: trimmed, without duplicates (any
// case), at most ArchKeywordsMax of at most archKeywordMaxRunes characters.
func archKeywords(raw []string) ([]string, error) {
	out := make([]string, 0, len(raw))
	seen := map[string]bool{}
	for _, k := range raw {
		c, err := intelLine("keyword", k, 1, archKeywordMaxRunes)
		if err != nil {
			return nil, err
		}
		if low := strings.ToLower(c); !seen[low] {
			seen[low] = true
			out = append(out, c)
		}
	}
	if len(out) > ArchKeywordsMax {
		return nil, invalid("at most %d keywords", ArchKeywordsMax)
	}
	return out, nil
}

// archDayStart is the start of the day of t in Vietnam time.
func archDayStart(t time.Time) time.Time {
	y, m, d := t.In(memoryDay).Date()
	return time.Date(y, m, d, 0, 0, 0, 0, memoryDay)
}

// archChatHidden is the condition, on the sources row alias src, that the
// source's chat is in Chat and hidden from AI for its owner now.
const archChatHidden = `(src.chat_id IS NOT NULL AND ` + intelChatHidden + `)`

const archSourceColumns = `src.id, src.kind, src.ref, src.title, src.origin, src.chat_id, src.joined_by_feature, src.state, src.cursor,
	src.seen, src.kept, src.trial_since, src.score, src.sample_reason, coalesce(src.decided_by, ''), src.decision_p, src.decision_reason,
	src.decided_at, src.ask_count, src.next_ask_at, src.read_state, coalesce(src.error, ''), src.join_requested_at, ` + archChatHidden + `,
	src.read_at, src.created_at`

func scanArchSource(r pgx.CollectableRow) (ArchSource, error) {
	var s ArchSource
	var score, p *int16
	var asks int16
	err := r.Scan(&s.ID, &s.Kind, &s.Ref, &s.Title, &s.Origin, &s.ChatID, &s.JoinedByFeature, &s.State, &s.Cursor,
		&s.Seen, &s.Kept, &s.TrialSince, &score, &s.SampleReason, &s.DecidedBy, &p, &s.DecisionReason,
		&s.DecidedAt, &asks, &s.NextAskAt, &s.ReadState, &s.Error, &s.JoinRequestedAt, &s.HiddenFromAI,
		&s.ReadAt, &s.CreatedAt)
	if score != nil {
		v := int(*score)
		s.Score = &v
	}
	if p != nil {
		v := int(*p)
		s.DecisionP = &v
	}
	s.AskCount = int(asks)
	return s, err
}

// archSourceRows lists owner's sources matching where (a condition on alias
// src, with $2 the time now), the first added first.
func archSourceRows(ctx context.Context, tx querier, owner int64, where string, now time.Time) ([]ArchSource, error) {
	rows, err := tx.Query(ctx, `SELECT `+archSourceColumns+` FROM kb.arch_sources src
		WHERE src.owner_id = $1 AND `+where+` ORDER BY src.created_at, src.id`, owner, now)
	if err != nil {
		return nil, fmt.Errorf("kb: architecture sources: %w", err)
	}
	list, err := pgx.CollectRows(rows, scanArchSource)
	if err != nil {
		return nil, fmt.Errorf("kb: architecture sources: %w", err)
	}
	if list == nil {
		list = []ArchSource{}
	}
	return list, nil
}

// lockArch serializes the changes of one owner's architecture sources.
func lockArch(ctx context.Context, tx pgx.Tx, owner int64) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('kb:arch-sources:' || $1::bigint::text, 0))`, owner); err != nil {
		return fmt.Errorf("kb: lock architecture sources: %w", err)
	}
	return nil
}

// ArchSources lists v's sources (the first added first), seed keywords,
// the machine chosen to read them and the one reading the intelligence
// sources.
func (s *Service) ArchSources(ctx context.Context, v Viewer) (ArchSourceList, error) {
	if v.guest() {
		return ArchSourceList{}, ErrForbidden
	}
	var out ArchSourceList
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var err error
		out, err = s.archSourceList(ctx, tx, sc.viewer)
		return err
	})
	return out, err
}

func (s *Service) archSourceList(ctx context.Context, tx querier, owner int64) (ArchSourceList, error) {
	sources, err := archSourceRows(ctx, tx, owner, `$2::timestamptz IS NOT NULL`, s.now())
	if err != nil {
		return ArchSourceList{}, err
	}
	out := ArchSourceList{Sources: sources, Keywords: []string{}}
	if out.Reader, err = s.chosenReader(ctx, tx, "kb.arch_settings", owner); err != nil {
		return ArchSourceList{}, err
	}
	if out.IntelReader, err = s.chosenReader(ctx, tx, "kb.intel_reader", owner); err != nil {
		return ArchSourceList{}, err
	}
	if out.Keywords, err = archKeywordsOf(ctx, tx, owner); err != nil {
		return ArchSourceList{}, err
	}
	return out, nil
}

func archKeywordsOf(ctx context.Context, tx querier, owner int64) ([]string, error) {
	var kw []string
	err := tx.QueryRow(ctx, `SELECT keywords FROM kb.arch_settings WHERE owner_id = $1`, owner).Scan(&kw)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("kb: architecture keywords: %w", err)
	}
	if kw == nil {
		kw = []string{}
	}
	return kw, nil
}

// SetArchReader chooses the machine of v that reads the architecture
// sources (0: none, nobody reads). A machine of someone else or a removed
// one is ErrNotFound. Changing the reader keeps the positions. It answers
// the list after the change.
func (s *Service) SetArchReader(ctx context.Context, v Viewer, machineID int64, opID string) (ArchSourceList, error) {
	if machineID < 0 {
		return ArchSourceList{}, invalid("machine id must not be negative")
	}
	if _, err := intelWrite(ctx, s, v, opID, "arch_reader_set", machineID, func(tx pgx.Tx) (bool, error) {
		if err := lockArch(ctx, tx, v.UserID); err != nil {
			return false, err
		}
		if machineID == 0 {
			if _, err := tx.Exec(ctx, `UPDATE kb.arch_settings SET machine_id = NULL, machine_name = '', chosen_at = NULL, seen_at = NULL
				WHERE owner_id = $1`, v.UserID); err != nil {
				return false, fmt.Errorf("kb: architecture reader: %w", err)
			}
			return true, nil
		}
		name, err := s.ownMachineName(ctx, tx, v.UserID, machineID)
		if err != nil {
			return false, err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO kb.arch_settings AS r (owner_id, machine_id, machine_name, chosen_at) VALUES ($1, $2, $3, $4)
			ON CONFLICT (owner_id) DO UPDATE SET machine_id = $2, machine_name = $3, chosen_at = $4, seen_at = NULL
			WHERE r.machine_id IS DISTINCT FROM $2`, v.UserID, machineID, name, s.now()); err != nil {
			return false, fmt.Errorf("kb: architecture reader: %w", err)
		}
		return true, nil
	}); err != nil {
		return ArchSourceList{}, err
	}
	return s.ArchSources(ctx, v)
}

// SetArchKeywords replaces v's seed keywords of the source scout. It
// answers the list after the change.
func (s *Service) SetArchKeywords(ctx context.Context, v Viewer, keywords []string, opID string) (ArchSourceList, error) {
	kw, err := archKeywords(keywords)
	if err != nil {
		return ArchSourceList{}, err
	}
	if _, err := intelWrite(ctx, s, v, opID, "arch_keywords_set", kw, func(tx pgx.Tx) (bool, error) {
		if _, err := tx.Exec(ctx, `INSERT INTO kb.arch_settings (owner_id, keywords) VALUES ($1, $2)
			ON CONFLICT (owner_id) DO UPDATE SET keywords = $2`, v.UserID, kw); err != nil {
			return false, fmt.Errorf("kb: architecture keywords: %w", err)
		}
		return true, nil
	}); err != nil {
		return ArchSourceList{}, err
	}
	return s.ArchSources(ctx, v)
}

// AddArchSource adds a source of v by hand: on trial at once, decided by
// the owner. A source already listed (in any state) is approved by the
// owner instead (OverrideArchSource). A Telegram channel waits to be joined.
// It answers the list after the change.
func (s *Service) AddArchSource(ctx context.Context, v Viewer, in ArchSourceInput, opID string) (ArchSourceList, error) {
	if err := in.check(); err != nil {
		return ArchSourceList{}, err
	}
	res, err := intelWrite(ctx, s, v, opID, "arch_source_add", in, func(tx pgx.Tx) (ArchDecided, error) {
		if err := lockArch(ctx, tx, v.UserID); err != nil {
			return ArchDecided{}, err
		}
		var id int64
		err := tx.QueryRow(ctx, `INSERT INTO kb.arch_sources (owner_id, kind, ref, title, origin, state, created_at)
			VALUES ($1, $2, $3, $4, 'owner', 'candidate', $5)
			ON CONFLICT (owner_id, kind, ref) DO UPDATE SET title = CASE WHEN excluded.title = '' THEN kb.arch_sources.title ELSE excluded.title END
			RETURNING id`, v.UserID, in.Kind, in.Ref, in.Title, s.now()).Scan(&id)
		if err != nil {
			return ArchDecided{}, fmt.Errorf("kb: add architecture source: %w", err)
		}
		return s.decideArch(ctx, tx, v.UserID, id, ArchDecision{Decision: ArchApprove}, ArchByOwner)
	})
	if err != nil {
		return ArchSourceList{}, err
	}
	s.runArchChannels(ctx, res)
	return s.ArchSources(ctx, v)
}

// OverrideArchSource records the owner's decision on one source of v:
// approve (on trial, or kept active), reject or drop. The owner's decision
// always wins and the Advisor never reverses it. A source of someone else is
// ErrNotFound. It answers the list after the change.
func (s *Service) OverrideArchSource(ctx context.Context, v Viewer, id int64, decision, opID string) (ArchSourceList, error) {
	switch decision {
	case ArchApprove, ArchReject, ArchDrop:
	default:
		return ArchSourceList{}, invalid("decision must be approve, reject or drop")
	}
	if id <= 0 {
		return ArchSourceList{}, ErrNotFound
	}
	type req struct {
		ID       int64
		Decision string
	}
	res, err := intelWrite(ctx, s, v, opID, "arch_source_override", req{id, decision}, func(tx pgx.Tx) (ArchDecided, error) {
		if err := lockArch(ctx, tx, v.UserID); err != nil {
			return ArchDecided{}, err
		}
		return s.decideArch(ctx, tx, v.UserID, id, ArchDecision{Decision: decision}, ArchByOwner)
	})
	if err != nil {
		return ArchSourceList{}, err
	}
	s.runArchChannels(ctx, res)
	return s.ArchSources(ctx, v)
}
