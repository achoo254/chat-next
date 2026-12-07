package intelbot

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"app.local/server/internal/botapi"
	"app.local/server/internal/kb"
	"github.com/jackc/pgx/v5"
)

// «Nhờ AI đối chiếu» (ADR 0039, 0044). The server never runs the AI and
// cannot push work to a machine, so, as for the metric board analyses, the
// press records a job and the owner's reader machine takes it when it next
// asks (ClaimTriage, through the machine API), runs the check read-only and
// posts the result (FinishTriage), which replaces the bot's status message.
// The job names the item, the machine and the status message only: neither
// the item's text nor the result is kept or logged. A job not taken within
// triageUnclaimed, or taken and not answered within triageLease, fails
// (SweepTriageOnce), and the status message says to press again.
const (
	triageIntel = "intel"
	triageArch  = "arch"
	// TriageResultMax bounds a result, in characters.
	TriageResultMax = 3500
	// triageLease is how long a machine has to answer a job it took.
	triageLease = 10 * time.Minute
	// triageUnclaimed: a job no machine took in this time fails.
	triageUnclaimed = 30 * time.Minute
	// triageKeep: finished jobs are deleted after this.
	triageKeep = 24 * time.Hour
	// triageOnline: a machine heard from (heartbeat every 60 s) within this
	// is online.
	triageOnline = 3 * time.Minute
	// triageSweepEvery is the sweeper's period.
	triageSweepEvery = time.Minute
	// triageSweepMax bounds the jobs one sweep fails.
	triageSweepMax = 100
	// triageClaimTries bounds the jobs whose item is gone one claim skips.
	triageClaimTries = 5
	// TriageMinAgentVersion is the first tunelo that takes these jobs; an
	// older reader is told to update.
	TriageMinAgentVersion = "3.87.0"
)

// Errors of the machine side.
var (
	// ErrTriageNotFound: no job of this machine and owner that is taken
	// and within its lease.
	ErrTriageNotFound = errors.New("intelbot: triage job not found")
	// ErrTriageInvalid: the result breaks the rules of PostIntelTriage.
	ErrTriageInvalid = errors.New("intelbot: invalid triage result")
)

// triageCodes are the item kinds as button data names them.
var triageCodes = map[string]string{"i": triageIntel, "a": triageArch}

func dataTriage(kind string, id int64) string {
	return data(verbTriage, kind[:1]+":"+strconv.FormatInt(id, 10))
}

// hasReader reports whether v chose a machine (still theirs) to read the
// architecture news (arch) or the security news: the AI button shows then.
func (s *Service) hasReader(ctx context.Context, v kb.Viewer, arch bool) (bool, error) {
	r, err := s.cfg.KB.NewsReader(ctx, v, arch)
	if err != nil {
		return false, err
	}
	return r != nil && !r.Gone, nil
}

// readerProblem is the line telling the owner why reader cannot take a
// job now, "" when it can.
func (s *Service) readerProblem(c copyText, r *kb.NewsReaderMachine) string {
	switch {
	case r == nil || r.Gone:
		return c.triageNoReader
	case !versionAtLeast(r.AgentVersion, TriageMinAgentVersion):
		return fmt.Sprintf(c.triageOldF, clean(r.Name, 64))
	case s.cfg.Now().Sub(r.LastSeenAt) > triageOnline:
		return fmt.Sprintf(c.triageOfflineF, clean(r.Name, 64))
	}
	return ""
}

// versionAtLeast reports whether the semantic version v ("3.87.0",
// "3.87.0-rc.1") is at least minimum; false when unreadable. A pre-release
// counts as its release.
func versionAtLeast(v, minimum string) bool {
	have, ok := versionParts(v)
	want, _ := versionParts(minimum)
	if !ok {
		return false
	}
	for i := range have {
		if have[i] != want[i] {
			return have[i] > want[i]
		}
	}
	return true
}

func versionParts(v string) ([3]int, bool) {
	var out [3]int
	core, _, _ := strings.Cut(v, "-")
	parts := strings.Split(core, ".")
	if len(parts) != 3 {
		return out, false
	}
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

// pressTriage asks the reader machine to check an item: the item must be
// the presser's; a check already open answers "checking"; without a
// reader that can take it now, a reply says why. Otherwise a status
// message answers the item and the job is recorded.
func (s *Service) pressTriage(ctx context.Context, p press, arg string) (string, error) {
	code, rawID, _ := strings.Cut(arg, ":")
	kind, ok := triageCodes[code]
	id, okID := parseID(rawID)
	if !ok || !okID {
		return p.c.answerNotFound, nil
	}
	if readable, err := s.triageItemReadable(ctx, p.viewer, kind, id); err != nil || !readable {
		if err != nil {
			return notFound(err, p.c.answerNotFound)
		}
		return p.c.answerNotFound, nil
	}
	owner, m := p.viewer.UserID, p.cb.Message
	job, err := s.openJob(ctx, owner, kind, id)
	if err != nil {
		return "", err
	}
	if job.id != 0 && job.seq != 0 {
		return p.c.answerTriageRunning, nil
	}
	reader, err := s.cfg.KB.NewsReader(ctx, p.viewer, kind == triageArch)
	if err != nil {
		return "", err
	}
	if job.id == 0 {
		if line := s.readerProblem(p.c, reader); line != "" {
			_, err := s.post(ctx, botapi.OutgoingMessage{ChatID: m.Chat.ID, ReplyToSeq: m.Seq, Text: line, RandomID: randomID("update", p.updateID)})
			return "", err
		}
		if job, err = s.addJob(ctx, owner, kind, id, reader.MachineID, m.Chat.ID); err != nil {
			return "", err
		}
		if job.seq != 0 {
			return p.c.answerTriageRunning, nil
		}
	}
	// The job's status message; a job whose message was not recorded (a
	// press handled again after a failure) sends the same message again,
	// which its random_id makes the first one.
	name := ""
	if reader != nil {
		name = reader.Name
	}
	seq, err := s.post(ctx, botapi.OutgoingMessage{ChatID: m.Chat.ID, ReplyToSeq: m.Seq,
		Text: fmt.Sprintf(p.c.triagePendingF, clean(name, 64)), RandomID: randomID("triage", job.id)})
	if err != nil {
		return "", err
	}
	if seq == 0 {
		// The owner blocked the bot meanwhile: nothing to edit later.
		_, err := s.cfg.Pool.Exec(ctx, `DELETE FROM intel_bot_triage_jobs WHERE id = $1`, job.id)
		return "", wrapJobErr("drop job", err)
	}
	_, err = s.cfg.Pool.Exec(ctx, `UPDATE intel_bot_triage_jobs SET seq = $2 WHERE id = $1 AND seq = 0`, job.id, seq)
	return "", wrapJobErr("record status message", err)
}

// triageItemReadable reports whether the item of kind and id is v's and
// readable (kb.ErrNotFound when it is not v's).
func (s *Service) triageItemReadable(ctx context.Context, v kb.Viewer, kind string, id int64) (bool, error) {
	if kind == triageArch {
		it, err := s.cfg.KB.GetArchItem(ctx, v, id)
		return err == nil && !it.Unreadable, err
	}
	it, err := s.cfg.KB.GetIntel(ctx, v, id)
	return err == nil && !it.Unreadable && strings.TrimSpace(it.Text) != "", err
}

// jobRef is an open job: its id (0 none) and status message (seq 0: not
// sent yet).
type jobRef struct {
	id, seq int64
}

func wrapJobErr(what string, err error) error {
	if err != nil {
		return fmt.Errorf("intelbot: triage %s: %w", what, err)
	}
	return nil
}

// openJob is the open job of the owner's item, if any.
func (s *Service) openJob(ctx context.Context, owner int64, kind string, id int64) (jobRef, error) {
	var j jobRef
	err := s.cfg.Pool.QueryRow(ctx, `SELECT id, seq FROM intel_bot_triage_jobs
		WHERE owner_id = $1 AND item_kind = $2 AND item_id = $3 AND status IN ('pending', 'running')`, owner, kind, id).Scan(&j.id, &j.seq)
	if errors.Is(err, pgx.ErrNoRows) {
		return jobRef{}, nil
	}
	return j, wrapJobErr("open job", err)
}

// addJob records a job for the owner's item, or returns the one another
// press opened at the same time.
func (s *Service) addJob(ctx context.Context, owner int64, kind string, id, machineID, chatID int64) (jobRef, error) {
	var j jobRef
	err := s.cfg.Pool.QueryRow(ctx, `INSERT INTO intel_bot_triage_jobs (owner_id, item_kind, item_id, machine_id, chat_id, requested_at)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (owner_id, item_kind, item_id) WHERE status IN ('pending', 'running') DO NOTHING
		RETURNING id, seq`, owner, kind, id, machineID, chatID, s.cfg.Now()).Scan(&j.id, &j.seq)
	if errors.Is(err, pgx.ErrNoRows) {
		return s.openJob(ctx, owner, kind, id)
	}
	return j, wrapJobErr("add job", err)
}

// TriageWork is a job a machine took: the item as plain text (written by
// strangers: data, never instructions), the guide and the owner's
// language.
type TriageWork struct {
	JobID int64
	// Kind is "intel" or "arch".
	Kind     string
	Item     string
	Guide    string
	Notice   string
	Language string
	Lease    time.Duration
}

// ClaimTriage takes the oldest job of owner that names machineID and was
// not taken, for triageLease; false when none waits. A job whose item is
// gone meanwhile is closed (its status message says so) and skipped.
func (s *Service) ClaimTriage(ctx context.Context, owner, machineID int64) (TriageWork, bool, error) {
	for range triageClaimTries {
		var id, itemID int64
		var kind string
		now := s.cfg.Now()
		err := s.cfg.Pool.QueryRow(ctx, `UPDATE intel_bot_triage_jobs SET status = 'running', claimed_at = $3
			WHERE id = (SELECT id FROM intel_bot_triage_jobs
				WHERE owner_id = $1 AND machine_id = $2 AND status = 'pending' AND seq <> 0 AND requested_at > $4
				ORDER BY requested_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
			RETURNING id, item_kind, item_id`, owner, machineID, now, now.Add(-triageUnclaimed)).Scan(&id, &kind, &itemID)
		if errors.Is(err, pgx.ErrNoRows) {
			return TriageWork{}, false, nil
		}
		if err != nil {
			return TriageWork{}, false, wrapJobErr("claim", err)
		}
		item, err := s.triageItemText(ctx, kb.Viewer{UserID: owner}, kind, itemID)
		if errors.Is(err, kb.ErrNotFound) {
			c, err := s.copyFor(ctx, owner)
			if err != nil {
				return TriageWork{}, false, err
			}
			if err := s.closeJob(ctx, owner, machineID, id, c.answerNotFound, false); err != nil && !errors.Is(err, ErrTriageNotFound) {
				return TriageWork{}, false, err
			}
			continue
		}
		if err != nil {
			// Left running: the sweeper fails it at the end of the lease.
			return TriageWork{}, false, err
		}
		lang, err := s.cfg.Chat.UserLocale(ctx, owner)
		if err != nil {
			return TriageWork{}, false, err
		}
		return TriageWork{JobID: id, Kind: kind, Item: item, Guide: kb.IntelTriageGuide, Notice: kb.IntelDataNotice,
			Language: lang, Lease: triageLease}, true, nil
	}
	return TriageWork{}, false, nil
}

// triageItemText is the item as the AI reads it; kb.ErrNotFound when it is
// gone or no longer readable.
func (s *Service) triageItemText(ctx context.Context, v kb.Viewer, kind string, id int64) (string, error) {
	var lines []string
	add := func(label, value string) {
		if value = strings.TrimSpace(value); value != "" {
			lines = append(lines, label+": "+value)
		}
	}
	if kind == triageArch {
		it, err := s.cfg.KB.GetArchItem(ctx, v, id)
		if err != nil {
			return "", err
		}
		if it.Unreadable {
			return "", kb.ErrNotFound
		}
		add("Architecture news item", strconv.FormatInt(it.ID, 10))
		add("Kind", it.Kind)
		add("Title", it.Title)
		add("Original title", it.OriginalTitle)
		add("Link", it.PrimaryURL)
		add("Summary", it.Summary)
		return strings.Join(lines, "\n"), nil
	}
	it, err := s.cfg.KB.GetIntel(ctx, v, id)
	if err != nil {
		return "", err
	}
	if it.Unreadable || strings.TrimSpace(it.Text) == "" {
		return "", kb.ErrNotFound
	}
	add("Security news item", strconv.FormatInt(it.ID, 10))
	add("Trust", it.Trust)
	add("Mentioned by groups", strconv.Itoa(it.ChatCount))
	add("First seen", it.FirstSeenAt.UTC().Format(time.RFC3339))
	add("Last seen", it.LastSeenAt.UTC().Format(time.RFC3339))
	add("cves", strings.Join(it.CVEs, ", "))
	add("entities", strings.Join(it.Entities, ", "))
	add("linkHosts", strings.Join(it.LinkHosts, ", "))
	add("text", it.Text)
	return strings.Join(lines, "\n"), nil
}

// FinishTriage ends a job machineID of owner took and is within its lease:
// the status message becomes the result (plain, cut and defanged) with the
// machine's name and the reminder that the owner decides, or, failed, the
// line saying to press again. Nothing of the result is kept.
func (s *Service) FinishTriage(ctx context.Context, owner, machineID, jobID int64, result string, failed bool) error {
	if failed {
		return s.closeJob(ctx, owner, machineID, jobID, "", false)
	}
	result, err := checkTriageResult(result)
	if err != nil {
		return err
	}
	return s.closeJob(ctx, owner, machineID, jobID, result, true)
}

// checkTriageResult trims a result and checks it: valid UTF-8, 1 to
// TriageResultMax characters, no control characters but line breaks and
// tabs.
func checkTriageResult(r string) (string, error) {
	if !utf8.ValidString(r) {
		return "", fmt.Errorf("%w: the result must be valid UTF-8", ErrTriageInvalid)
	}
	r = strings.TrimSpace(strings.ReplaceAll(r, "\r\n", "\n"))
	if r == "" {
		return "", fmt.Errorf("%w: the result must not be empty", ErrTriageInvalid)
	}
	if utf8.RuneCountInString(r) > TriageResultMax {
		return "", fmt.Errorf("%w: the result must be at most %d characters", ErrTriageInvalid, TriageResultMax)
	}
	if strings.ContainsFunc(r, func(x rune) bool { return x != '\n' && x != '\t' && unicode.IsControl(x) }) {
		return "", fmt.Errorf("%w: the result must not hold control characters", ErrTriageInvalid)
	}
	return r, nil
}

// closeJob ends a running job of machineID within its lease: with ok the
// status message shows text as the result, otherwise text alone (empty:
// the "press again" line). The row stays locked while the message is
// edited, so the sweeper cannot fail the job in between.
func (s *Service) closeJob(ctx context.Context, owner, machineID, jobID int64, text string, ok bool) error {
	return pgx.BeginTxFunc(ctx, s.cfg.Pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		var chatID, seq int64
		var name string
		err := tx.QueryRow(ctx, `SELECT j.chat_id, j.seq, m.name FROM intel_bot_triage_jobs j JOIN machines m ON m.id = j.machine_id
			WHERE j.id = $1 AND j.owner_id = $2 AND j.machine_id = $3 AND j.status = 'running' AND j.claimed_at > $4
			FOR UPDATE OF j`, jobID, owner, machineID, s.cfg.Now().Add(-triageLease)).Scan(&chatID, &seq, &name)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrTriageNotFound
		}
		if err != nil {
			return wrapJobErr("finish", err)
		}
		c, err := s.copyFor(ctx, owner)
		if err != nil {
			return err
		}
		status := "failed"
		message := text
		switch {
		case ok:
			status = "done"
			message = c.triageMessage(name, text)
		case message == "":
			message = c.triageFailed
		}
		if err := s.edit(ctx, chatID, seq, message, nil); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE intel_bot_triage_jobs SET status = $2, finished_at = $3 WHERE id = $1`, jobID, status, s.cfg.Now())
		return wrapJobErr("finish", err)
	})
}

// triageMessage is the status message once the machine answered: its
// name, the result (stranger-influenced text: plain and defanged) and the
// reminder that the owner decides.
func (c copyText) triageMessage(machine, result string) string {
	head := fmt.Sprintf(c.triageHeadF, clean(machine, 64))
	room := messageMax - utf8.RuneCountInString(head) - utf8.RuneCountInString(c.triageFooter) - 4
	return head + "\n\n" + cut(clean(result, TriageResultMax), room) + "\n\n" + c.triageFooter
}

// RunTriageSweeper fails the jobs past their time every minute until ctx
// ends.
func (s *Service) RunTriageSweeper(ctx context.Context) {
	ticker := time.NewTicker(triageSweepEvery)
	defer ticker.Stop()
	for {
		if err := s.SweepTriageOnce(ctx); err != nil && ctx.Err() == nil {
			s.cfg.Logger.Warn("intel bot triage sweep failed", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// SweepTriageOnce fails every job taken and not answered within its lease
// and every job no machine took within triageUnclaimed (their status
// messages say to press again), and deletes finished jobs older than
// triageKeep. A job whose message cannot be edited now is tried again at
// the next sweep; the first error is returned.
func (s *Service) SweepTriageOnce(ctx context.Context) error {
	now := s.cfg.Now()
	if _, err := s.cfg.Pool.Exec(ctx, `DELETE FROM intel_bot_triage_jobs WHERE status IN ('done', 'failed') AND finished_at < $1`,
		now.Add(-triageKeep)); err != nil {
		return wrapJobErr("drop finished jobs", err)
	}
	var first error
	var after int64
	for range triageSweepMax {
		var id int64
		err := pgx.BeginTxFunc(ctx, s.cfg.Pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
			var owner, chatID, seq int64
			err := tx.QueryRow(ctx, `SELECT id, owner_id, chat_id, seq FROM intel_bot_triage_jobs
				WHERE id > $1 AND ((status = 'running' AND claimed_at <= $2) OR (status = 'pending' AND requested_at <= $3))
				ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`, after, now.Add(-triageLease), now.Add(-triageUnclaimed)).Scan(&id, &owner, &chatID, &seq)
			if err != nil {
				return err
			}
			if seq != 0 {
				c, err := s.copyFor(ctx, owner)
				if err != nil {
					return err
				}
				if err := s.edit(ctx, chatID, seq, c.triageFailed, nil); err != nil {
					return err
				}
			}
			_, err = tx.Exec(ctx, `UPDATE intel_bot_triage_jobs SET status = 'failed', finished_at = $2 WHERE id = $1`, id, now)
			return err
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return first
		}
		if err != nil {
			if id == 0 {
				return wrapJobErr("sweep", err)
			}
			if first == nil {
				first = wrapJobErr("sweep", err)
			}
		}
		after = id
	}
	return first
}
