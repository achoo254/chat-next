package kb

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// The intelligence sources (ADR 0041): the chats an owner's tunelo machine
// reads for security news, one list for the account, kept here with how far
// each was read. The owner chooses one machine to read them (the reader);
// the web offers only machines that hold an Advisor key, because the reader
// weighs every message with that key. Only the reader moves a source's read
// position and state (ReportIntelSources); any other machine is told it is
// not the reader and stops. Changing the reader keeps the positions, so the
// next machine reads on from where the last one stopped.
//
// A chat hidden from AI cannot be turned on as a source, and the list says
// of each source whether its chat is hidden from AI now; the reader also
// checks again before it reads, as Chat refuses a hidden chat. Nothing here
// holds a message: titles, ids, positions and a short state.

// IntelSourcesMax is the most chats an owner reads as sources.
const IntelSourcesMax = 50

const intelSourceTitleMax = 120

// The states of a source, as the reader reports them.
const (
	IntelSourceOK     = "ok"
	IntelSourceHidden = "hidden"
	IntelSourceNoAI   = "no_ai"
	IntelSourceError  = "error"
)

// ErrIntelNotReader refuses a report from a machine that is not the
// owner's chosen reader: it must stop reading.
var ErrIntelNotReader = errors.New("kb: this machine is not the chosen reader of the intelligence sources")

var (
	intelAppPattern   = regexp.MustCompile(`^[a-z0-9_-]{0,32}$`)
	intelErrorPattern = regexp.MustCompile(`^[a-z_]{1,48}$`)
)

// IntelSource is one source as the owner sees it.
type IntelSource struct {
	ChatID int64  `json:"chat_id"`
	Title  string `json:"title"`
	App    string `json:"app"`
	// SeenSeq is the newest message read; nil before the reader first
	// noted the chat's newest message.
	SeenSeq *int64 `json:"seen_seq"`
	State   string `json:"state"`
	// Error is a short code with state error; "" otherwise.
	Error string `json:"error,omitempty"`
	// HiddenFromAI: the owner hides the chat from AI now (or is no longer
	// in it), so nothing of it is read.
	HiddenFromAI bool       `json:"hidden_from_ai"`
	ReadAt       *time.Time `json:"read_at"`
	CreatedAt    time.Time  `json:"created_at"`
}

// IntelReaderMachine is the machine the owner chose to read the sources.
type IntelReaderMachine struct {
	MachineID int64  `json:"machine_id"`
	Name      string `json:"name"`
	// Gone: the machine was removed from the account since.
	Gone     bool       `json:"gone"`
	ChosenAt time.Time  `json:"chosen_at"`
	SeenAt   *time.Time `json:"seen_at"`
}

// IntelSourceList is the owner's sources and their reader.
type IntelSourceList struct {
	// Reader is nil while no machine is chosen.
	Reader  *IntelReaderMachine `json:"reader"`
	Sources []IntelSource       `json:"sources"`
}

// IntelSourceInput turns a chat on as a source (or renames one).
type IntelSourceInput struct {
	ChatID int64
	Title  string
	App    string
}

// IntelReading is what a machine is told to read.
type IntelReading struct {
	// Reader: the machine is the chosen reader. When false, Sources is
	// empty and the machine reads nothing.
	Reader  bool          `json:"reader"`
	Sources []IntelSource `json:"sources"`
}

// IntelSourceUpdate is what the reader says of one source after a look.
type IntelSourceUpdate struct {
	ChatID int64 `json:"chat_id"`
	// SeenSeq is the newest message read; nil keeps the position. A
	// position never goes back: only the owner turning the source off and
	// on again starts it afresh.
	SeenSeq *int64 `json:"seen_seq"`
	State   string `json:"state"`
	Error   string `json:"error,omitempty"`
}

// IntelReported says what ReportIntelSources changed.
type IntelReported struct {
	Updated int `json:"updated"`
}

// IntelImportSource is one source of a machine's former local list.
type IntelImportSource struct {
	ChatID  int64  `json:"chat_id"`
	Title   string `json:"title"`
	App     string `json:"app"`
	SeenSeq *int64 `json:"seen_seq"`
}

// IntelImport is a machine's former local list, handed over once.
type IntelImport struct {
	MachineID int64 `json:"machine_id"`
	// HasAI: the machine holds an Advisor key; with no reader chosen yet
	// it becomes the reader, as it was reading these sources until now.
	HasAI   bool                `json:"has_ai"`
	Sources []IntelImportSource `json:"sources"`
}

// IntelImported says what ImportIntelSources did.
type IntelImported struct {
	// Already: the account had sources; nothing was imported.
	Already  bool `json:"already"`
	Imported int  `json:"imported"`
	// Skipped chats are hidden from AI, left, or invalid.
	Skipped   int  `json:"skipped"`
	ReaderSet bool `json:"reader_set"`
}

// intelSourceTitle cleans a title: control characters as spaces, trimmed,
// at most intelSourceTitleMax characters.
func intelSourceTitle(raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", invalid("title must be valid UTF-8")
	}
	t := strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, raw))
	if utf8.RuneCountInString(t) > intelSourceTitleMax {
		t = strings.TrimSpace(string([]rune(t)[:intelSourceTitleMax]))
	}
	return t, nil
}

func intelSourceApp(raw string) (string, error) {
	a := strings.ToLower(strings.TrimSpace(raw))
	if !intelAppPattern.MatchString(a) {
		return "", invalid("app must be a short lowercase name")
	}
	return a, nil
}

func (in *IntelSourceInput) check() error {
	if in.ChatID <= 0 {
		return invalid("chat id must be a positive integer")
	}
	var err error
	if in.Title, err = intelSourceTitle(in.Title); err != nil {
		return err
	}
	in.App, err = intelSourceApp(in.App)
	return err
}

func (u *IntelSourceUpdate) check() error {
	if u.ChatID <= 0 {
		return invalid("chat id must be a positive integer")
	}
	if u.SeenSeq != nil && *u.SeenSeq < 0 {
		return invalid("seen seq must not be negative")
	}
	switch u.State {
	case IntelSourceOK, IntelSourceHidden, IntelSourceNoAI:
		u.Error = ""
	case IntelSourceError:
		if u.Error == "" {
			u.Error = "failed"
		}
		if !intelErrorPattern.MatchString(u.Error) {
			return invalid("error must be a short code of lower-case letters and _")
		}
	default:
		return invalid("state must be ok, hidden, no_ai or error")
	}
	return nil
}

// intelChatHidden is the condition, on the sources row alias src, that its
// chat is hidden from AI for its owner now: hidden, or the owner is no
// longer a member of a live chat (missing data counts as hidden).
const intelChatHidden = `NOT EXISTS (SELECT 1 FROM public.chat_members cm
	JOIN public.chats c ON c.id = cm.chat_id AND c.deleted_at IS NULL
	WHERE cm.chat_id = src.chat_id AND cm.user_id = src.owner_id AND cm.left_at IS NULL AND cm.hidden_from_ai IS FALSE)`

const intelSourceColumns = `src.chat_id, src.title, src.app, src.seen_seq, src.state, coalesce(src.error, ''), ` + intelChatHidden + `,
	src.read_at, src.created_at`

func scanIntelSource(r pgx.CollectableRow) (IntelSource, error) {
	var s IntelSource
	err := r.Scan(&s.ChatID, &s.Title, &s.App, &s.SeenSeq, &s.State, &s.Error, &s.HiddenFromAI, &s.ReadAt, &s.CreatedAt)
	return s, err
}

// querier is a transaction that reads.
type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func intelSourceRows(ctx context.Context, tx querier, owner int64) ([]IntelSource, error) {
	rows, err := tx.Query(ctx, `SELECT `+intelSourceColumns+` FROM kb.intel_sources src WHERE src.owner_id = $1 ORDER BY src.created_at, src.chat_id`, owner)
	if err != nil {
		return nil, fmt.Errorf("kb: intelligence sources: %w", err)
	}
	list, err := pgx.CollectRows(rows, scanIntelSource)
	if err != nil {
		return nil, fmt.Errorf("kb: intelligence sources: %w", err)
	}
	if list == nil {
		list = []IntelSource{}
	}
	return list, nil
}

// settleIntelSources records that owner's list is managed on the server:
// a machine's former local list is never taken again.
func (s *Service) settleIntelSources(ctx context.Context, tx pgx.Tx, owner int64) error {
	if _, err := tx.Exec(ctx, `INSERT INTO kb.intel_sources_settled (owner_id, settled_at) VALUES ($1, $2) ON CONFLICT (owner_id) DO NOTHING`,
		owner, s.now()); err != nil {
		return fmt.Errorf("kb: intelligence sources: %w", err)
	}
	return nil
}

// liveReader is the condition, on the reader row alias r, that its machine
// is still a machine of the owner in this tenant ($3), not removed.
const liveReader = `EXISTS (SELECT 1 FROM public.machines m
	WHERE m.id = r.machine_id AND m.user_id = r.owner_id AND m.tenant_id = $3 AND m.revoked_at IS NULL)`

// lockIntelSources serializes the changes of one owner's sources.
func lockIntelSources(ctx context.Context, tx pgx.Tx, owner int64) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('kb:intel-sources:' || $1::bigint::text, 0))`, owner); err != nil {
		return fmt.Errorf("kb: lock intelligence sources: %w", err)
	}
	return nil
}

// ownMachineName is the name of a live machine of owner; ErrNotFound for
// a machine of someone else, a revoked one, or none.
func (s *Service) ownMachineName(ctx context.Context, tx pgx.Tx, owner, machineID int64) (string, error) {
	if machineID <= 0 {
		return "", ErrNotFound
	}
	var name string
	err := tx.QueryRow(ctx, `SELECT name FROM public.machines WHERE id = $1 AND user_id = $2 AND tenant_id = $3 AND revoked_at IS NULL`,
		machineID, owner, s.tenantID).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", fmt.Errorf("kb: machine: %w", err)
	}
	return name, nil
}

// OwnMachine is a machine of the owner that can be chosen to read news.
type OwnMachine struct {
	ID   int64
	Name string
}

// OwnMachines lists v's machines still on the account, by name.
func (s *Service) OwnMachines(ctx context.Context, v Viewer) ([]OwnMachine, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	var out []OwnMachine
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT id, name FROM public.machines WHERE user_id = $1 AND tenant_id = $2 AND revoked_at IS NULL ORDER BY name, id`,
			sc.viewer, s.tenantID)
		if err != nil {
			return fmt.Errorf("kb: machines: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (OwnMachine, error) {
			var m OwnMachine
			return m, r.Scan(&m.ID, &m.Name)
		})
		if err != nil {
			return fmt.Errorf("kb: machines: %w", err)
		}
		return nil
	})
	return out, err
}

// chatReadableForIntel says whether owner is a current member of a live
// chat chatID that is not hidden from AI: ErrNotFound when not a member,
// ErrInvalid when hidden.
func chatReadableForIntel(ctx context.Context, tx pgx.Tx, owner, chatID int64) error {
	var hidden *bool
	err := tx.QueryRow(ctx, `SELECT cm.hidden_from_ai FROM public.chat_members cm
		JOIN public.chats c ON c.id = cm.chat_id AND c.deleted_at IS NULL
		WHERE cm.chat_id = $1 AND cm.user_id = $2 AND cm.left_at IS NULL`, chatID, owner).Scan(&hidden)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("kb: chat: %w", err)
	}
	if hidden == nil || *hidden {
		return invalid("the chat is hidden from AI: show it to AI first")
	}
	return nil
}

// IntelSources lists v's sources, the first added first, and the machine
// chosen to read them.
func (s *Service) IntelSources(ctx context.Context, v Viewer) (IntelSourceList, error) {
	if v.guest() {
		return IntelSourceList{}, ErrForbidden
	}
	var out IntelSourceList
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var err error
		out, err = s.intelSourceList(ctx, tx, sc.viewer)
		return err
	})
	return out, err
}

func (s *Service) intelSourceList(ctx context.Context, tx querier, owner int64) (IntelSourceList, error) {
	sources, err := intelSourceRows(ctx, tx, owner)
	if err != nil {
		return IntelSourceList{}, err
	}
	reader, err := s.chosenReader(ctx, tx, "kb.intel_reader", owner)
	if err != nil {
		return IntelSourceList{}, err
	}
	return IntelSourceList{Sources: sources, Reader: reader}, nil
}

// chosenReader is the machine owner chose in table (kb.intel_reader or
// kb.arch_settings, a constant of this package), nil while none is chosen.
func (s *Service) chosenReader(ctx context.Context, tx querier, table string, owner int64) (*IntelReaderMachine, error) {
	var r IntelReaderMachine
	err := tx.QueryRow(ctx, `SELECT r.machine_id, coalesce(m.name, r.machine_name), m.id IS NULL, r.chosen_at, r.seen_at
		FROM `+table+` r
		LEFT JOIN public.machines m ON m.id = r.machine_id AND m.user_id = r.owner_id AND m.tenant_id = $2 AND m.revoked_at IS NULL
		WHERE r.owner_id = $1 AND r.machine_id IS NOT NULL`, owner, s.tenantID).Scan(&r.MachineID, &r.Name, &r.Gone, &r.ChosenAt, &r.SeenAt)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return nil, nil
	case err != nil:
		return nil, fmt.Errorf("kb: reader machine: %w", err)
	}
	return &r, nil
}

// SetIntelSource turns a chat of v on as a source (on), or off. Turning on
// a source again only refreshes its title and app. A chat v is not in is
// ErrNotFound; one hidden from AI cannot be turned on. Turning off a chat
// that is no source does nothing. It answers the list after the change.
func (s *Service) SetIntelSource(ctx context.Context, v Viewer, in IntelSourceInput, on bool, opID string) (IntelSourceList, error) {
	if err := in.check(); err != nil {
		return IntelSourceList{}, err
	}
	type req struct {
		In IntelSourceInput
		On bool
	}
	if _, err := intelWrite(ctx, s, v, opID, "intel_source_set", req{in, on}, func(tx pgx.Tx) (bool, error) {
		if err := lockIntelSources(ctx, tx, v.UserID); err != nil {
			return false, err
		}
		if err := s.settleIntelSources(ctx, tx, v.UserID); err != nil {
			return false, err
		}
		if !on {
			if _, err := tx.Exec(ctx, `DELETE FROM kb.intel_sources WHERE owner_id = $1 AND chat_id = $2`, v.UserID, in.ChatID); err != nil {
				return false, fmt.Errorf("kb: remove intelligence source: %w", err)
			}
			return true, nil
		}
		if err := chatReadableForIntel(ctx, tx, v.UserID, in.ChatID); err != nil {
			return false, err
		}
		var count int
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT count(*), coalesce(bool_or(chat_id = $2), false) FROM kb.intel_sources WHERE owner_id = $1`,
			v.UserID, in.ChatID).Scan(&count, &exists); err != nil {
			return false, fmt.Errorf("kb: intelligence sources: %w", err)
		}
		if !exists && count >= IntelSourcesMax {
			return false, invalid("at most %d chats can be sources", IntelSourcesMax)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO kb.intel_sources (owner_id, chat_id, title, app, created_at) VALUES ($1, $2, $3, $4, $5)
			ON CONFLICT (owner_id, chat_id) DO UPDATE SET
				title = CASE WHEN excluded.title = '' THEN kb.intel_sources.title ELSE excluded.title END, app = excluded.app`,
			v.UserID, in.ChatID, in.Title, in.App, s.now()); err != nil {
			return false, fmt.Errorf("kb: add intelligence source: %w", err)
		}
		return true, nil
	}); err != nil {
		return IntelSourceList{}, err
	}
	return s.IntelSources(ctx, v)
}

// SetIntelReader chooses the machine of v that reads the sources (0: none,
// nobody reads). A machine of someone else or a removed one is
// ErrNotFound. A new reader reads on from the positions kept; the states
// the previous one left are cleared. It answers the list after the change.
func (s *Service) SetIntelReader(ctx context.Context, v Viewer, machineID int64, opID string) (IntelSourceList, error) {
	if machineID < 0 {
		return IntelSourceList{}, invalid("machine id must not be negative")
	}
	if _, err := intelWrite(ctx, s, v, opID, "intel_reader_set", machineID, func(tx pgx.Tx) (bool, error) {
		if err := lockIntelSources(ctx, tx, v.UserID); err != nil {
			return false, err
		}
		if err := s.settleIntelSources(ctx, tx, v.UserID); err != nil {
			return false, err
		}
		if machineID == 0 {
			if _, err := tx.Exec(ctx, `DELETE FROM kb.intel_reader WHERE owner_id = $1`, v.UserID); err != nil {
				return false, fmt.Errorf("kb: intelligence reader: %w", err)
			}
			return true, nil
		}
		name, err := s.ownMachineName(ctx, tx, v.UserID, machineID)
		if err != nil {
			return false, err
		}
		return true, s.chooseIntelReader(ctx, tx, v.UserID, machineID, name)
	}); err != nil {
		return IntelSourceList{}, err
	}
	return s.IntelSources(ctx, v)
}

// chooseIntelReader makes machineID the reader of owner; when it is
// another machine than before, the states the previous one left go.
func (s *Service) chooseIntelReader(ctx context.Context, tx pgx.Tx, owner, machineID int64, name string) error {
	tag, err := tx.Exec(ctx, `INSERT INTO kb.intel_reader AS r (owner_id, machine_id, machine_name, chosen_at) VALUES ($1, $2, $3, $4)
		ON CONFLICT (owner_id) DO UPDATE SET machine_id = $2, machine_name = $3, chosen_at = $4, seen_at = NULL
		WHERE r.machine_id <> $2`, owner, machineID, name, s.now())
	if err != nil {
		return fmt.Errorf("kb: intelligence reader: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return nil
	}
	if _, err := tx.Exec(ctx, `UPDATE kb.intel_sources SET state = 'ok', error = NULL WHERE owner_id = $1`, owner); err != nil {
		return fmt.Errorf("kb: intelligence sources: %w", err)
	}
	return nil
}

// IntelSourcesForReader is what machineID of v reads: every source with
// its position when it is the chosen reader and still a machine of v,
// nothing otherwise.
func (s *Service) IntelSourcesForReader(ctx context.Context, v Viewer, machineID int64) (IntelReading, error) {
	if v.guest() {
		return IntelReading{}, ErrForbidden
	}
	if machineID <= 0 {
		return IntelReading{}, invalid("machine id must be a positive integer")
	}
	out := IntelReading{Sources: []IntelSource{}}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.intel_reader r WHERE r.owner_id = $1 AND r.machine_id = $2 AND `+liveReader+`)`,
			sc.viewer, machineID, s.tenantID).Scan(&out.Reader); err != nil {
			return fmt.Errorf("kb: intelligence reader: %w", err)
		}
		if !out.Reader {
			return nil
		}
		var err error
		out.Sources, err = intelSourceRows(ctx, tx, sc.viewer)
		return err
	})
	return out, err
}

// ReportIntelSources records what the reader machineID of v did in one
// look: the position and state of each source it read (a source removed
// meanwhile is left out), and that it was seen. Any other machine, or the
// reader once removed from the account, gets ErrIntelNotReader. A position
// never goes back and a report without one keeps it. A report is not kept to
// answer a retry: sending it twice writes the same values twice.
//
// A source the owner turned off and on again between the reader's read and
// its report takes the reader's position for that chat. That is left as is:
// the position is where the reader already read to, it never goes back, so
// nothing is read twice; only messages from before turning it on again,
// which the reader was reading anyway, are not skipped.
func (s *Service) ReportIntelSources(ctx context.Context, v Viewer, machineID int64, updates []IntelSourceUpdate) (IntelReported, error) {
	if v.guest() {
		return IntelReported{}, ErrForbidden
	}
	if machineID <= 0 {
		return IntelReported{}, invalid("machine id must be a positive integer")
	}
	if len(updates) > IntelSourcesMax {
		return IntelReported{}, invalid("at most %d sources in a report", IntelSourcesMax)
	}
	for i := range updates {
		if err := updates[i].check(); err != nil {
			return IntelReported{}, fmt.Errorf("source %d: %w", i+1, err)
		}
	}
	var out IntelReported
	err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
		if err := s.writer(ctx, tx, v); err != nil {
			return err
		}
		if err := lockIntelSources(ctx, tx, v.UserID); err != nil {
			return err
		}
		now := s.now()
		tag, err := tx.Exec(ctx, `UPDATE kb.intel_reader r SET seen_at = $4 WHERE r.owner_id = $1 AND r.machine_id = $2 AND `+liveReader,
			v.UserID, machineID, s.tenantID, now)
		if err != nil {
			return fmt.Errorf("kb: intelligence reader: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return ErrIntelNotReader
		}
		for _, u := range updates {
			var errCode *string
			if u.Error != "" {
				errCode = &u.Error
			}
			tag, err := tx.Exec(ctx, `UPDATE kb.intel_sources SET
					seen_seq = CASE WHEN $3::bigint IS NULL THEN seen_seq ELSE greatest(coalesce(seen_seq, $3::bigint), $3::bigint) END,
					state = $4, error = $5,
					read_at = CASE WHEN $4 = 'ok' THEN $6 ELSE read_at END
				WHERE owner_id = $1 AND chat_id = $2`, v.UserID, u.ChatID, u.SeenSeq, u.State, errCode, now)
			if err != nil {
				return fmt.Errorf("kb: intelligence source: %w", err)
			}
			out.Updated += int(tag.RowsAffected())
		}
		return nil
	})
	return out, err
}

// ImportIntelSources takes a machine's former local list once: only while
// v's list was never settled on the server (no source was ever turned on or
// off there, no reader chosen, no list handed over before), so a second
// machine with an old list of its own, or one after the owner emptied the
// list, changes nothing (Already). A chat v is no longer in, one hidden from AI,
// or one past IntelSourcesMax is skipped. With no reader chosen yet and an
// Advisor key on the machine (HasAI), the machine becomes the reader, as it
// read these sources until now.
func (s *Service) ImportIntelSources(ctx context.Context, v Viewer, in IntelImport, opID string) (IntelImported, error) {
	if in.MachineID <= 0 {
		return IntelImported{}, invalid("machine id must be a positive integer")
	}
	if len(in.Sources) > IntelSourcesMax {
		return IntelImported{}, invalid("at most %d sources", IntelSourcesMax)
	}
	return intelWrite(ctx, s, v, opID, "intel_sources_import", in, func(tx pgx.Tx) (IntelImported, error) {
		var out IntelImported
		if err := lockIntelSources(ctx, tx, v.UserID); err != nil {
			return out, err
		}
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.intel_sources_settled WHERE owner_id = $1)
				OR EXISTS (SELECT 1 FROM kb.intel_sources WHERE owner_id = $1)`, v.UserID).Scan(&out.Already); err != nil {
			return out, fmt.Errorf("kb: intelligence sources: %w", err)
		}
		if err := s.settleIntelSources(ctx, tx, v.UserID); err != nil {
			return out, err
		}
		if out.Already {
			return out, nil
		}
		now := s.now()
		for _, src := range in.Sources {
			one := IntelSourceInput{ChatID: src.ChatID, Title: src.Title, App: src.App}
			if one.check() != nil || (src.SeenSeq != nil && *src.SeenSeq < 0) {
				out.Skipped++
				continue
			}
			err := chatReadableForIntel(ctx, tx, v.UserID, one.ChatID)
			if errors.Is(err, ErrNotFound) || errors.Is(err, ErrInvalid) {
				out.Skipped++
				continue
			}
			if err != nil {
				return out, err
			}
			tag, err := tx.Exec(ctx, `INSERT INTO kb.intel_sources (owner_id, chat_id, title, app, seen_seq, created_at) VALUES ($1, $2, $3, $4, $5, $6)
				ON CONFLICT (owner_id, chat_id) DO NOTHING`, v.UserID, one.ChatID, one.Title, one.App, src.SeenSeq, now)
			if err != nil {
				return out, fmt.Errorf("kb: import intelligence sources: %w", err)
			}
			if tag.RowsAffected() == 0 {
				out.Skipped++
				continue
			}
			out.Imported++
		}
		if !in.HasAI || out.Imported == 0 {
			return out, nil
		}
		var chosen bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.intel_reader WHERE owner_id = $1)`, v.UserID).Scan(&chosen); err != nil {
			return out, fmt.Errorf("kb: intelligence reader: %w", err)
		}
		if chosen {
			return out, nil
		}
		name, err := s.ownMachineName(ctx, tx, v.UserID, in.MachineID)
		if errors.Is(err, ErrNotFound) {
			return out, nil
		}
		if err != nil {
			return out, err
		}
		if err := s.chooseIntelReader(ctx, tx, v.UserID, in.MachineID, name); err != nil {
			return out, err
		}
		out.ReaderSet = true
		return out, nil
	})
}
