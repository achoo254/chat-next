package kb

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// The calls of the architecture reader machine (ADR 0042), through the MCP
// tools kb_arch_*: what to read, what was read, the scout's candidates, the
// Advisor's decisions (arch_decide.go) and the news (arch_items.go). Every
// one names the calling machine; only the owner's chosen reader is
// answered, any other machine reads nothing and its writes get
// ErrArchNotReader.

// ArchReading is what a machine is told to read.
type ArchReading struct {
	// Reader: the machine is the chosen reader. When false, the lists are
	// empty and the machine reads nothing.
	Reader   bool     `json:"reader"`
	Keywords []string `json:"keywords"`
	// Sources are those on trial or active, and the candidates due for the
	// Advisor's decision.
	Sources []ArchSource `json:"sources"`
	// Known is every source of the owner in any state, kind and ref only,
	// so the scout leaves out what was listed already.
	Known []ArchKnownSource `json:"known"`
}

// ArchKnownSource names a source of any state.
type ArchKnownSource struct {
	Kind string `json:"kind"`
	Ref  string `json:"ref"`
}

// ArchSourceUpdate is what the reader says of one source after a look.
type ArchSourceUpdate struct {
	ID int64 `json:"id"`
	// Cursor is how far it read; nil keeps it.
	Cursor    *string `json:"cursor"`
	SeenAdd   int     `json:"seen_add"`
	KeptAdd   int     `json:"kept_add"`
	ReadState string  `json:"read_state"`
	Error     string  `json:"error,omitempty"`
}

// ArchReported says what ReportArchSources changed.
type ArchReported struct {
	Updated int `json:"updated"`
}

// ArchCandidateInput is a source the scout found, scored on a sample.
type ArchCandidateInput struct {
	ArchSourceInput
	Score        int    `json:"score"`
	SampleReason string `json:"sample_reason"`
}

// ArchCandidatesAdded says what AddArchCandidates did.
type ArchCandidatesAdded struct {
	Added int `json:"added"`
	// Existing candidates were listed already, in any state.
	Existing int `json:"existing"`
	// Capped candidates were past ArchCandidatesPerDay.
	Capped int `json:"capped"`
}

func (u *ArchSourceUpdate) check() error {
	if u.ID <= 0 {
		return invalid("id must be a positive integer")
	}
	if u.Cursor != nil {
		c, err := intelLine("cursor", *u.Cursor, 1, archCursorMaxRunes)
		if err != nil {
			return err
		}
		u.Cursor = &c
	}
	if u.SeenAdd < 0 || u.SeenAdd > archCountAddMax || u.KeptAdd < 0 || u.KeptAdd > archCountAddMax {
		return invalid("seen_add and kept_add must be 0 to %d", archCountAddMax)
	}
	switch u.ReadState {
	case ArchReadOK, ArchReadHidden, ArchReadNoAI:
		u.Error = ""
	case ArchReadError:
		if u.Error == "" {
			u.Error = "failed"
		}
		if !intelErrorPattern.MatchString(u.Error) {
			return invalid("error must be a short code of lower-case letters and _")
		}
	default:
		return invalid("read_state must be ok, hidden, no_ai or error")
	}
	return nil
}

func (c *ArchCandidateInput) check() error {
	if err := c.ArchSourceInput.check(); err != nil {
		return err
	}
	if c.Score < 0 || c.Score > 100 {
		return invalid("score must be 0 to 100")
	}
	var err error
	c.SampleReason, err = cleanArchLine("sample_reason", c.SampleReason, archReasonMaxRunes)
	return err
}

// archReaderCondition is the condition, on the settings row alias r, that
// machine $2 is owner $1's chosen reader and still a live machine of the
// owner in tenant $3.
const archReaderCondition = `r.owner_id = $1 AND r.machine_id = $2 AND ` + liveReader

// archReaderSeen notes that machineID, the chosen reader of owner, called;
// ErrArchNotReader for any other machine.
func (s *Service) archReaderSeen(ctx context.Context, tx pgx.Tx, owner, machineID int64) error {
	tag, err := tx.Exec(ctx, `UPDATE kb.arch_settings r SET seen_at = $4 WHERE `+archReaderCondition, owner, machineID, s.tenantID, s.now())
	if err != nil {
		return fmt.Errorf("kb: architecture reader: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrArchNotReader
	}
	return nil
}

// archMachineWrite runs fn as a write of the reader machineID of v, once
// per operation id, under the lock of v's architecture sources.
func archMachineWrite[Req, Res any](ctx context.Context, s *Service, v Viewer, machineID int64, opID, kind string, req Req, fn func(tx pgx.Tx) (Res, error)) (Res, error) {
	var zero Res
	if machineID <= 0 {
		return zero, invalid("machine id must be a positive integer")
	}
	return intelWrite(ctx, s, v, opID, kind, req, func(tx pgx.Tx) (Res, error) {
		if err := lockArch(ctx, tx, v.UserID); err != nil {
			return zero, err
		}
		if err := s.archReaderSeen(ctx, tx, v.UserID, machineID); err != nil {
			return zero, err
		}
		return fn(tx)
	})
}

// ArchSourcesForReader is what machineID of v reads: the seed keywords, the
// sources on trial or active, and the candidates due for a decision, when it
// is the chosen reader and still a machine of v; nothing otherwise.
func (s *Service) ArchSourcesForReader(ctx context.Context, v Viewer, machineID int64) (ArchReading, error) {
	if v.guest() {
		return ArchReading{}, ErrForbidden
	}
	if machineID <= 0 {
		return ArchReading{}, invalid("machine id must be a positive integer")
	}
	out := ArchReading{Keywords: []string{}, Sources: []ArchSource{}, Known: []ArchKnownSource{}}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.arch_settings r WHERE `+archReaderCondition+`)`,
			sc.viewer, machineID, s.tenantID).Scan(&out.Reader); err != nil {
			return fmt.Errorf("kb: architecture reader: %w", err)
		}
		if !out.Reader {
			return nil
		}
		var err error
		if out.Keywords, err = archKeywordsOf(ctx, tx, sc.viewer); err != nil {
			return err
		}
		out.Sources, err = archSourceRows(ctx, tx, sc.viewer,
			`(src.state IN ('trial', 'active') OR (src.state = 'candidate' AND (src.next_ask_at IS NULL OR src.next_ask_at <= $2)))`, s.now())
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT kind, ref FROM kb.arch_sources WHERE owner_id = $1 ORDER BY id`, sc.viewer)
		if err != nil {
			return fmt.Errorf("kb: architecture sources known: %w", err)
		}
		known, err := pgx.CollectRows(rows, pgx.RowToStructByPos[ArchKnownSource])
		if err != nil {
			return fmt.Errorf("kb: architecture sources known: %w", err)
		}
		if known != nil {
			out.Known = known
		}
		return nil
	})
	return out, err
}

// ReportArchSources records what the reader machineID of v did in one look:
// the position, the counts read and kept, and the read state of each source
// it reads (others are left out). A channel waiting to be joined keeps that
// state. opID makes the report count once.
func (s *Service) ReportArchSources(ctx context.Context, v Viewer, machineID int64, updates []ArchSourceUpdate, opID string) (ArchReported, error) {
	if len(updates) > ArchBatchMax {
		return ArchReported{}, invalid("at most %d sources in a report", ArchBatchMax)
	}
	for i := range updates {
		if err := updates[i].check(); err != nil {
			return ArchReported{}, fmt.Errorf("source %d: %w", i+1, err)
		}
	}
	type req struct {
		MachineID int64
		Updates   []ArchSourceUpdate
	}
	return archMachineWrite(ctx, s, v, machineID, opID, "arch_report", req{machineID, updates}, func(tx pgx.Tx) (ArchReported, error) {
		var out ArchReported
		now := s.now()
		for _, u := range updates {
			var errCode *string
			if u.Error != "" {
				errCode = &u.Error
			}
			// In SET, read_state is the value before the update.
			tag, err := tx.Exec(ctx, `UPDATE kb.arch_sources SET cursor = coalesce($3, cursor), seen = seen + $4, kept = kept + $5,
					read_state = CASE WHEN read_state = 'waiting_join' THEN read_state ELSE $6 END,
					error = CASE WHEN read_state = 'waiting_join' THEN error ELSE $7 END,
					read_at = CASE WHEN $6 = 'ok' THEN $8 ELSE read_at END
				WHERE owner_id = $1 AND id = $2 AND state IN ('trial', 'active')`,
				v.UserID, u.ID, u.Cursor, u.SeenAdd, u.KeptAdd, u.ReadState, errCode, now)
			if err != nil {
				return out, fmt.Errorf("kb: architecture source: %w", err)
			}
			out.Updated += int(tag.RowsAffected())
		}
		return out, nil
	})
}

// AddArchCandidates lists the scout's candidates of v, found by the reader
// machineID: a source listed already in any state is left as it is, and at
// most ArchCandidatesPerDay new ones are added per day (Vietnam time). A new
// candidate is due for the Advisor's decision at once.
func (s *Service) AddArchCandidates(ctx context.Context, v Viewer, machineID int64, in []ArchCandidateInput, opID string) (ArchCandidatesAdded, error) {
	if len(in) == 0 || len(in) > ArchBatchMax {
		return ArchCandidatesAdded{}, invalid("send 1 to %d candidates", ArchBatchMax)
	}
	for i := range in {
		if err := in[i].check(); err != nil {
			return ArchCandidatesAdded{}, fmt.Errorf("candidate %d: %w", i+1, err)
		}
	}
	type req struct {
		MachineID  int64
		Candidates []ArchCandidateInput
	}
	return archMachineWrite(ctx, s, v, machineID, opID, "arch_candidates_add", req{machineID, in}, func(tx pgx.Tx) (ArchCandidatesAdded, error) {
		var out ArchCandidatesAdded
		now := s.now()
		var today int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM kb.arch_sources WHERE owner_id = $1 AND origin = 'scout' AND created_at >= $2`,
			v.UserID, archDayStart(now)).Scan(&today); err != nil {
			return out, fmt.Errorf("kb: architecture candidates: %w", err)
		}
		for _, c := range in {
			var exists bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.arch_sources WHERE owner_id = $1 AND kind = $2 AND ref = $3)`,
				v.UserID, c.Kind, c.Ref).Scan(&exists); err != nil {
				return out, fmt.Errorf("kb: architecture candidates: %w", err)
			}
			if exists {
				out.Existing++
				continue
			}
			if today >= ArchCandidatesPerDay {
				out.Capped++
				continue
			}
			if _, err := tx.Exec(ctx, `INSERT INTO kb.arch_sources (owner_id, kind, ref, title, origin, state, score, sample_reason, next_ask_at, created_at)
				VALUES ($1, $2, $3, $4, 'scout', 'candidate', $5, $6, $7, $7)`,
				v.UserID, c.Kind, c.Ref, c.Title, c.Score, c.SampleReason, now); err != nil {
				return out, fmt.Errorf("kb: add architecture candidate: %w", err)
			}
			today++
			out.Added++
		}
		return out, nil
	})
}

// DecideArchSource records the Advisor's decision, handed over by the reader
// machineID of v, on one source of v. It is ignored (applied false) when the
// owner decided on the source, or when it does not fit the source's state.
// A source of someone else is ErrNotFound.
func (s *Service) DecideArchSource(ctx context.Context, v Viewer, machineID int64, d ArchDecision, opID string) (ArchDecided, error) {
	if err := d.check(); err != nil {
		return ArchDecided{}, err
	}
	type req struct {
		MachineID int64
		Decision  ArchDecision
	}
	res, err := archMachineWrite(ctx, s, v, machineID, opID, "arch_decide", req{machineID, d}, func(tx pgx.Tx) (ArchDecided, error) {
		return s.decideArch(ctx, tx, v.UserID, d.ID, d, ArchByAdvisor)
	})
	if err != nil {
		return ArchDecided{}, err
	}
	s.runArchChannels(ctx, res)
	if res.Applied && d.Decision == ArchApprove {
		s.announceArchSource(ctx, v, d.ID)
	}
	return res, nil
}

// announceArchSource tells the owner of v that the Advisor added source id
// (ArchNotifier), best effort after the commit.
func (s *Service) announceArchSource(ctx context.Context, v Viewer, id int64) {
	if s.arch == nil || s.arch.notifier == nil {
		return
	}
	list, err := s.ArchSources(ctx, v)
	if err != nil {
		return
	}
	for _, src := range list.Sources {
		if src.ID == id {
			// Best effort: the source is on trial whether or not the owner hears of it.
			_ = s.arch.notifier.NotifyArchSourceAdded(ctx, v.UserID, src)
			return
		}
	}
}
