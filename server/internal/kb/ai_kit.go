package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// The user's AI kit (ADR 0050): the Claude Code plugins the user wrote,
// every version kept. An AI session sends a whole plugin as a proposal
// (ProposeAIKit); one of the user's tunelo machines checks it and records
// what its checks and Jev found (ReviewAIKit), approving it only when Jev
// is sure, else leaving it for the user (DecideAIKit). Approval gives the
// version its number and writes it into plugin.json. The machine holding
// the publish lease (ClaimAIKitPublish) pushes approved versions into the
// user's marketplace repository and marks them published (AIKitPublished):
// the server holds no GitHub key. A rollback (RollbackAIKit) publishes an
// older version's files again under a new number, without new checks: they
// were approved once. Each machine reports what it runs (ReportAIKitMachine).

// Bounds of the AI kit, besides those of one version (ai_kit_bundle.go).
const (
	// MaxAIKitPlugins is how many plugins (not counting deleted ones) a user keeps.
	MaxAIKitPlugins = 50
	// MaxAIKitPending is how many proposals may wait at once.
	MaxAIKitPending = 20
	// MaxAIKitReportBytes bounds a machine's report and a check report.
	MaxAIKitReportBytes = 64 * 1024
	maxAIKitJevBytes    = 16 * 1024
	maxAIKitSummary     = 2000
	maxAIKitReason      = 1000
	// MaxAIKitReviewBatch is the most proposals a machine checks per call.
	MaxAIKitReviewBatch = 10
)

// AIKitPublishLeaseTTL is how long a machine holds the publish lease after
// it last claimed it.
const AIKitPublishLeaseTTL = 15 * time.Minute

// The states of a version.
const (
	KitProposed  = "proposed"
	KitRejected  = "rejected"
	KitApproved  = "approved"
	KitPublished = "published"
)

// The outcomes of a machine's review.
const (
	KitApprove = "approve"
	KitReject  = "reject"
	KitWait    = "wait"
)

// defaultKitProposer names the proposer of a session that did not say its
// machine.
const defaultKitProposer = "session"

var (
	// ErrKitChanged refuses a proposal or decision made from a version that
	// is no longer the plugin's latest: read the plugin again.
	ErrKitChanged = errors.New("kb: the plugin changed since it was read; nothing was changed: read it again and propose from its latest version")
	// ErrKitNotPending refuses a decision on a proposal that is not waiting
	// for it (already decided, or not checked by a machine yet).
	ErrKitNotPending = errors.New("kb: the proposal is not waiting for this decision")
	// ErrKitNotPublisher refuses marking versions published by a machine
	// that does not hold the publish lease.
	ErrKitNotPublisher = errors.New("kb: this machine does not hold the publish lease; claim it again")
)

var (
	aiKitName   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)
	gitCommitID = regexp.MustCompile(`^[0-9a-f]{7,64}$`)
)

// AIKitPlugin is one plugin as listed.
type AIKitPlugin struct {
	Name        string `json:"name"`
	Scope       string `json:"scope"`
	Repo        string `json:"repo,omitempty"`
	Description string `json:"description"`
	// LatestVersion is the last approved version; "" before the first.
	LatestVersion string `json:"latest_version,omitempty"`
	// LatestStatus is approved or published.
	LatestStatus string `json:"latest_status,omitempty"`
	// Pending counts the proposals waiting.
	Pending   int       `json:"pending"`
	Deleted   bool      `json:"deleted,omitempty"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// AIKitVersion is one version or proposal of a plugin, without its files.
type AIKitVersion struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
	// Version is "" until approved.
	Version       string          `json:"version,omitempty"`
	Status        string          `json:"status"`
	SHA256        string          `json:"sha256"`
	Size          int             `json:"size"`
	Files         int             `json:"files"`
	BaseVersion   string          `json:"base_version,omitempty"`
	Bump          string          `json:"bump"`
	Summary       string          `json:"summary"`
	ProposedBy    string          `json:"proposed_by"`
	CheckReport   json.RawMessage `json:"check_report,omitempty"`
	ReviewedBy    string          `json:"reviewed_by,omitempty"`
	Decision      string          `json:"decision,omitempty"`
	Jev           json.RawMessage `json:"jev,omitempty"`
	Reason        string          `json:"reason,omitempty"`
	RollbackOf    string          `json:"rollback_of,omitempty"`
	PublishCommit string          `json:"publish_commit,omitempty"`
	ProposedAt    time.Time       `json:"proposed_at"`
	DecidedAt     *time.Time      `json:"decided_at,omitempty"`
	PublishedAt   *time.Time      `json:"published_at,omitempty"`
}

// AIKitBundle is a version with its plugin's scope and its files.
type AIKitBundle struct {
	AIKitVersion
	Scope    string      `json:"scope"`
	Repo     string      `json:"repo,omitempty"`
	FileList []AIKitFile `json:"file_list"`
}

const aiKitVersionColumns = `v.id, v.name, coalesce(v.version, ''), v.status, v.sha256, v.size, v.files, coalesce(v.base_version, ''), v.bump,
	v.summary, v.proposed_by, v.check_report, coalesce(v.reviewed_by, ''), coalesce(v.decision, ''), v.jev, coalesce(v.reason, ''),
	coalesce(v.rollback_of, ''), coalesce(v.publish_commit, ''), v.proposed_at, v.decided_at, v.published_at`

func scanAIKitVersion(r pgx.Row, extra ...any) (AIKitVersion, error) {
	var a AIKitVersion
	err := r.Scan(append([]any{&a.ID, &a.Name, &a.Version, &a.Status, &a.SHA256, &a.Size, &a.Files, &a.BaseVersion, &a.Bump,
		&a.Summary, &a.ProposedBy, &a.CheckReport, &a.ReviewedBy, &a.Decision, &a.Jev, &a.Reason,
		&a.RollbackOf, &a.PublishCommit, &a.ProposedAt, &a.DecidedAt, &a.PublishedAt}, extra...)...)
	return a, err
}

// jsonParam is raw as a jsonb parameter, NULL when empty.
func jsonParam(raw json.RawMessage) any {
	if len(raw) == 0 {
		return nil
	}
	return string(raw)
}

// checkJSONObject checks that raw is one JSON object of at most maxBytes,
// holding no secret. Empty passes unless required.
func checkJSONObject(raw json.RawMessage, field string, maxBytes int, required bool) error {
	if len(raw) == 0 {
		if required {
			return invalid("%s is required", field)
		}
		return nil
	}
	if len(raw) > maxBytes || !json.Valid(raw) || !strings.HasPrefix(strings.TrimSpace(string(raw)), "{") {
		return invalid("%s must be a JSON object of at most %d bytes", field, maxBytes)
	}
	if err := refuseSecrets(string(raw)); err != nil {
		return fmt.Errorf("%s: %w", field, err)
	}
	return nil
}

// checkKitMachine checks and lower-cases a machine name (as the memory
// sync names it); "" becomes def, or is refused when def is "".
func checkKitMachine(machine *string, def string) error {
	if strings.TrimSpace(*machine) == "" {
		if def == "" {
			return invalid("machine is required")
		}
		*machine = def
		return nil
	}
	sc := MemoryScope{Machine: *machine}
	if err := sc.validate(); err != nil {
		return err
	}
	*machine = sc.Machine
	return nil
}

func checkKitText(text *string, field string, maxChars int, required bool) error {
	*text = strings.TrimSpace(*text)
	if (required && *text == "") || !utf8.ValidString(*text) || utf8.RuneCountInString(*text) > maxChars {
		if required {
			return invalid("%s must be 1 to %d characters", field, maxChars)
		}
		return invalid("%s is at most %d characters", field, maxChars)
	}
	if err := refuseSecrets(*text); err != nil {
		return fmt.Errorf("%s: %w", field, err)
	}
	return nil
}

// ------------------------------------------------------------ reads

// ListAIKit returns every plugin of v, deleted ones included, by name.
func (s *Service) ListAIKit(ctx context.Context, v Viewer) ([]AIKitPlugin, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	var out []AIKitPlugin
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var err error
		out, err = listAIKit(ctx, tx, sc.viewer)
		return err
	})
	return out, err
}

// listAIKit returns every plugin of owner, by name.
func listAIKit(ctx context.Context, tx pgx.Tx, owner int64) ([]AIKitPlugin, error) {
	rows, err := tx.Query(ctx, `SELECT p.name, p.scope, coalesce(p.repo, ''), p.description, coalesce(p.latest_version, ''), coalesce(l.status, ''),
			(SELECT count(*) FROM kb.ai_kit_versions q WHERE q.owner_id = p.owner_id AND q.name = p.name AND q.status = 'proposed'),
			p.deleted, p.created_at, p.updated_at
		FROM kb.ai_kit_plugins p
		LEFT JOIN kb.ai_kit_versions l ON l.owner_id = p.owner_id AND l.name = p.name AND l.version = p.latest_version
		WHERE p.owner_id = $1 ORDER BY p.name`, owner)
	if err != nil {
		return nil, fmt.Errorf("kb: ai kit: %w", err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[AIKitPlugin])
	if err != nil {
		return nil, fmt.Errorf("kb: ai kit: %w", err)
	}
	if out == nil {
		out = []AIKitPlugin{}
	}
	return out, nil
}

// AIKitHistory returns every version and proposal of plugin name of v, the
// newest first, without files; ErrNotFound for no such plugin.
func (s *Service) AIKitHistory(ctx context.Context, v Viewer, name string) ([]AIKitVersion, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	var out []AIKitVersion
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM kb.ai_kit_plugins WHERE owner_id = $1 AND name = $2`, sc.viewer, name).Scan(&n); err != nil {
			return fmt.Errorf("kb: ai kit history: %w", err)
		}
		if n == 0 {
			return ErrNotFound
		}
		rows, err := tx.Query(ctx, `SELECT `+aiKitVersionColumns+` FROM kb.ai_kit_versions v
			WHERE v.owner_id = $1 AND v.name = $2 ORDER BY v.id DESC`, sc.viewer, name)
		if err != nil {
			return fmt.Errorf("kb: ai kit history: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (AIKitVersion, error) { return scanAIKitVersion(r) })
		if err != nil {
			return fmt.Errorf("kb: ai kit history: %w", err)
		}
		return nil
	})
	return out, err
}

// GetAIKitVersion returns approved version (or, for "", the latest one) of
// plugin name of v with its files; ErrNotFound when there is none.
func (s *Service) GetAIKitVersion(ctx context.Context, v Viewer, name, version string) (AIKitBundle, error) {
	if v.guest() {
		return AIKitBundle{}, ErrForbidden
	}
	if version != "" && !semverPattern.MatchString(version) {
		return AIKitBundle{}, invalid("version must be x.y.z")
	}
	return s.aiKitBundle(ctx, v, `p.name = $2 AND v.version = CASE WHEN $3 = '' THEN p.latest_version ELSE $3 END`, name, version)
}

// GetAIKitVersionByID returns version or proposal id of v, whatever its
// state, with its files; ErrNotFound when v has none of that id.
func (s *Service) GetAIKitVersionByID(ctx context.Context, v Viewer, id int64) (AIKitBundle, error) {
	if v.guest() {
		return AIKitBundle{}, ErrForbidden
	}
	return s.aiKitBundle(ctx, v, `v.id = $2`, id)
}

// aiKitBundle reads the one version of v's plugins matching where (its
// parameters from $2) with its plugin's scope and its files.
func (s *Service) aiKitBundle(ctx context.Context, v Viewer, where string, args ...any) (AIKitBundle, error) {
	var out AIKitBundle
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var bundle []byte
		var err error
		out.AIKitVersion, err = scanAIKitVersion(tx.QueryRow(ctx, `SELECT `+aiKitVersionColumns+`, p.scope, coalesce(p.repo, ''), v.bundle
			FROM kb.ai_kit_plugins p JOIN kb.ai_kit_versions v ON v.owner_id = p.owner_id AND v.name = p.name
			WHERE p.owner_id = $1 AND `+where, append([]any{sc.viewer}, args...)...), &out.Scope, &out.Repo, &bundle)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("kb: ai kit version: %w", err)
		}
		out.FileList, err = unpackAIKit(bundle)
		return err
	})
	return out, err
}

// AIKitReviewQueue returns up to limit proposals of v no machine checked
// yet, the oldest first, with their files.
func (s *Service) AIKitReviewQueue(ctx context.Context, v Viewer, limit int) ([]AIKitBundle, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	if limit <= 0 || limit > MaxAIKitReviewBatch {
		return nil, invalid("limit must be 1 to %d", MaxAIKitReviewBatch)
	}
	out := []AIKitBundle{}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT `+aiKitVersionColumns+`, p.scope, coalesce(p.repo, ''), v.bundle
			FROM kb.ai_kit_versions v JOIN kb.ai_kit_plugins p ON p.owner_id = v.owner_id AND p.name = v.name
			WHERE v.owner_id = $1 AND v.status = 'proposed' AND v.check_report IS NULL ORDER BY v.proposed_at, v.id LIMIT $2`, sc.viewer, limit)
		if err != nil {
			return fmt.Errorf("kb: ai kit queue: %w", err)
		}
		type row struct {
			b      AIKitBundle
			bundle []byte
		}
		got, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
			var x row
			var err error
			x.b.AIKitVersion, err = scanAIKitVersion(r, &x.b.Scope, &x.b.Repo, &x.bundle)
			return x, err
		})
		if err != nil {
			return fmt.Errorf("kb: ai kit queue: %w", err)
		}
		for _, x := range got {
			if x.b.FileList, err = unpackAIKit(x.bundle); err != nil {
				return err
			}
			out = append(out, x.b)
		}
		return nil
	})
	return out, err
}

// ------------------------------------------------------------ proposals

// AIKitPropose is a whole plugin an AI session proposes as its next version.
type AIKitPropose struct {
	// ProposedBy is the machine of the session ("" for session).
	ProposedBy string `json:"proposed_by"`
	Name       string `json:"name"`
	// Scope is global or repo; "" keeps the plugin's (or, for a new one,
	// repo when Repo is given, else global).
	Scope string `json:"scope"`
	// Repo is the repository (host/owner/name) a repo plugin is for.
	Repo string `json:"repo"`
	// BaseVersion is the plugin's latest version the proposal starts from;
	// "" for a new plugin, or one never approved.
	BaseVersion string `json:"base_version"`
	// Bump is patch (default), minor or major.
	Bump    string      `json:"bump"`
	Summary string      `json:"summary"`
	Files   []AIKitFile `json:"files"`
}

// check validates p and returns its bundle and its manifest description.
func (p *AIKitPropose) check() ([]byte, string, error) {
	if err := checkKitMachine(&p.ProposedBy, defaultKitProposer); err != nil {
		return nil, "", err
	}
	if !aiKitName.MatchString(p.Name) {
		return nil, "", invalid("name must be 1 to 64 lower-case letters, digits or hyphens, starting with a letter or digit")
	}
	sc := MemoryScope{Repo: p.Repo}
	if err := sc.validate(); err != nil {
		return nil, "", err
	}
	p.Repo = sc.Repo
	switch {
	case p.Scope == "" || (p.Scope == "global" && p.Repo == "") || (p.Scope == "repo" && p.Repo != ""):
	case p.Scope == "global" || p.Scope == "repo":
		return nil, "", invalid("a repo plugin names its repo, a global one none")
	default:
		return nil, "", invalid("scope must be global or repo")
	}
	if p.BaseVersion != "" && !semverPattern.MatchString(p.BaseVersion) {
		return nil, "", invalid("base_version must be x.y.z, or empty for a plugin never approved")
	}
	if p.Bump == "" {
		p.Bump = "patch"
	}
	if !slices.Contains([]string{"patch", "minor", "major"}, p.Bump) {
		return nil, "", invalid("bump must be patch, minor or major")
	}
	if err := checkKitText(&p.Summary, "summary", maxAIKitSummary, true); err != nil {
		return nil, "", err
	}
	desc, err := checkAIKitFiles(p.Name, p.Files)
	if err != nil {
		return nil, "", err
	}
	bundle, err := packAIKit(p.Files)
	if err != nil {
		return nil, "", err
	}
	if len(bundle) > MaxAIKitBundleBytes {
		return nil, "", invalid("a plugin is at most %d bytes compressed", MaxAIKitBundleBytes)
	}
	return bundle, desc, nil
}

// ProposeAIKit keeps p as a proposal of v, once per opID. The plugin must
// still be at p.BaseVersion, else ErrKitChanged; a new plugin is created
// with the proposal's scope, and an existing one keeps its own (a scope or
// repo that differs is refused). A text file holding a secret is refused.
func (s *Service) ProposeAIKit(ctx context.Context, v Viewer, p AIKitPropose, opID string) (AIKitVersion, error) {
	if v.guest() {
		return AIKitVersion{}, ErrForbidden
	}
	bundle, desc, err := p.check()
	if err != nil {
		return AIKitVersion{}, err
	}
	return writeOnce(ctx, s, v, opID, "propose_ai_kit", p, func(tx pgx.Tx) (AIKitVersion, error) {
		now := s.now()
		var scopeName, repo, latest string
		var deleted bool
		err := tx.QueryRow(ctx, `SELECT scope, coalesce(repo, ''), coalesce(latest_version, ''), deleted FROM kb.ai_kit_plugins
			WHERE owner_id = $1 AND name = $2 FOR UPDATE`, v.UserID, p.Name).Scan(&scopeName, &repo, &latest, &deleted)
		exists := err == nil
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return AIKitVersion{}, fmt.Errorf("kb: ai kit: %w", err)
		}
		if p.BaseVersion != latest {
			return AIKitVersion{}, ErrKitChanged
		}
		if exists && ((p.Scope != "" && p.Scope != scopeName) || (p.Repo != "" && p.Repo != repo)) {
			return AIKitVersion{}, invalid("the plugin is %s %s; a proposal keeps its scope and repo", scopeName, repo)
		}
		if !exists || deleted {
			var n int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM kb.ai_kit_plugins WHERE owner_id = $1 AND NOT deleted`, v.UserID).Scan(&n); err != nil {
				return AIKitVersion{}, fmt.Errorf("kb: ai kit: %w", err)
			}
			if n >= MaxAIKitPlugins {
				return AIKitVersion{}, invalid("at most %d plugins", MaxAIKitPlugins)
			}
		}
		var pending int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM kb.ai_kit_versions WHERE owner_id = $1 AND status = 'proposed'`, v.UserID).Scan(&pending); err != nil {
			return AIKitVersion{}, fmt.Errorf("kb: ai kit: %w", err)
		}
		if pending >= MaxAIKitPending {
			return AIKitVersion{}, invalid("at most %d proposals wait at once; wait for them to be decided", MaxAIKitPending)
		}
		if !exists {
			scopeName = p.Scope
			if scopeName == "" {
				scopeName = "global"
				if p.Repo != "" {
					scopeName = "repo"
				}
			}
			var repoParam any
			if p.Repo != "" {
				repoParam = p.Repo
			}
			if _, err := tx.Exec(ctx, `INSERT INTO kb.ai_kit_plugins (owner_id, name, scope, repo, description, created_at, updated_at)
				VALUES ($1, $2, $3, $4, $5, $6, $6)`, v.UserID, p.Name, scopeName, repoParam, desc, now); err != nil {
				return AIKitVersion{}, fmt.Errorf("kb: ai kit: %w", err)
			}
		}
		var base any
		if p.BaseVersion != "" {
			base = p.BaseVersion
		}
		out, err := scanAIKitVersion(tx.QueryRow(ctx, `INSERT INTO kb.ai_kit_versions AS v (owner_id, name, status, bundle, sha256, size, files,
				base_version, bump, summary, proposed_by, proposed_at)
			VALUES ($1, $2, 'proposed', $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING `+aiKitVersionColumns,
			v.UserID, p.Name, bundle, bundleSum(bundle), len(bundle), len(p.Files), base, p.Bump, p.Summary, p.ProposedBy, now))
		if err != nil {
			return AIKitVersion{}, fmt.Errorf("kb: ai kit: %w", err)
		}
		return out, nil
	})
}

// kitProposal is a proposal locked for a decision, with its plugin.
type kitProposal struct {
	name, status, base, bump, latest string
	checked                          bool
	bundle                           []byte
}

// lockKitProposal locks the plugin of proposal id of owner, then the
// proposal; ErrNotFound when owner has no such proposal.
func lockKitProposal(ctx context.Context, tx pgx.Tx, owner, id int64) (kitProposal, error) {
	var k kitProposal
	err := tx.QueryRow(ctx, `SELECT name FROM kb.ai_kit_versions WHERE owner_id = $1 AND id = $2`, owner, id).Scan(&k.name)
	if errors.Is(err, pgx.ErrNoRows) {
		return k, ErrNotFound
	}
	if err != nil {
		return k, fmt.Errorf("kb: ai kit proposal: %w", err)
	}
	if err := tx.QueryRow(ctx, `SELECT coalesce(latest_version, '') FROM kb.ai_kit_plugins WHERE owner_id = $1 AND name = $2 FOR UPDATE`,
		owner, k.name).Scan(&k.latest); err != nil {
		return k, fmt.Errorf("kb: ai kit proposal: %w", err)
	}
	if err := tx.QueryRow(ctx, `SELECT status, coalesce(base_version, ''), bump, check_report IS NOT NULL, bundle
		FROM kb.ai_kit_versions WHERE id = $1 FOR UPDATE`, id).Scan(&k.status, &k.base, &k.bump, &k.checked, &k.bundle); err != nil {
		return k, fmt.Errorf("kb: ai kit proposal: %w", err)
	}
	return k, nil
}

// approveKit approves proposal id (locked by lockKitProposal as k): it
// numbers it after the plugin's latest version, writes the number into its
// plugin.json, makes it the plugin's latest (bringing a deleted plugin
// back) and rejects the other proposals made from the same base as
// superseded.
func (s *Service) approveKit(ctx context.Context, tx pgx.Tx, owner, id int64, k kitProposal, decision string) (AIKitVersion, error) {
	if k.base != k.latest {
		return AIKitVersion{}, ErrKitChanged
	}
	version, err := nextAIKitVersion(k.latest, k.bump)
	if err != nil {
		return AIKitVersion{}, err
	}
	files, err := unpackAIKit(k.bundle)
	if err != nil {
		return AIKitVersion{}, err
	}
	bundle, desc, err := numberedBundle(files, version)
	if err != nil {
		return AIKitVersion{}, err
	}
	now := s.now()
	if _, err := tx.Exec(ctx, `UPDATE kb.ai_kit_versions SET version = $2, status = 'approved', bundle = $3, sha256 = $4, size = $5,
		decision = $6, decided_at = $7 WHERE id = $1`, id, version, bundle, bundleSum(bundle), len(bundle), decision, now); err != nil {
		return AIKitVersion{}, fmt.Errorf("kb: ai kit approve: %w", err)
	}
	if err := s.makeKitLatest(ctx, tx, owner, k.name, k.latest, version, desc, id); err != nil {
		return AIKitVersion{}, err
	}
	return kitVersionByID(ctx, tx, id)
}

// numberedBundle is the bundle of files with version in its plugin.json,
// and the manifest's description.
func numberedBundle(files []AIKitFile, version string) ([]byte, string, error) {
	files, err := withManifestVersion(files, version)
	if err != nil {
		return nil, "", err
	}
	var desc string
	for _, f := range files {
		if f.Path == aiKitManifest {
			var m struct {
				Description string `json:"description"`
			}
			if err := json.Unmarshal(f.Content, &m); err != nil {
				return nil, "", fmt.Errorf("kb: ai kit manifest: %w", err)
			}
			desc = m.Description
		}
	}
	bundle, err := packAIKit(files)
	return bundle, desc, err
}

// makeKitLatest makes version the latest of plugin name (whose latest was
// old) and rejects every other proposal made from old as superseded.
func (s *Service) makeKitLatest(ctx context.Context, tx pgx.Tx, owner int64, name, old, version, desc string, id int64) error {
	now := s.now()
	if _, err := tx.Exec(ctx, `UPDATE kb.ai_kit_plugins SET latest_version = $3, description = $4, deleted = false, updated_at = $5
		WHERE owner_id = $1 AND name = $2`, owner, name, version, desc, now); err != nil {
		return fmt.Errorf("kb: ai kit latest: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE kb.ai_kit_versions SET status = 'rejected', reason = 'superseded', decided_at = $5
		WHERE owner_id = $1 AND name = $2 AND status = 'proposed' AND id <> $3 AND base_version IS NOT DISTINCT FROM nullif($4, '')`,
		owner, name, id, old, now); err != nil {
		return fmt.Errorf("kb: ai kit latest: %w", err)
	}
	return nil
}

func kitVersionByID(ctx context.Context, tx pgx.Tx, id int64) (AIKitVersion, error) {
	out, err := scanAIKitVersion(tx.QueryRow(ctx, `SELECT `+aiKitVersionColumns+` FROM kb.ai_kit_versions v WHERE v.id = $1`, id))
	if err != nil {
		return AIKitVersion{}, fmt.Errorf("kb: ai kit version: %w", err)
	}
	return out, nil
}

// AIKitReview is what a machine's checks and Jev found on one proposal.
type AIKitReview struct {
	ID      int64  `json:"id"`
	Machine string `json:"machine"`
	// Report is the result of each check, a JSON object.
	Report json.RawMessage `json:"report"`
	// Outcome is approve (every check passed and Jev is sure), reject (a
	// check failed, or Jev is sure it should not ship) or wait (every check
	// passed and Jev is unsure: the user decides).
	Outcome string `json:"outcome"`
	// Jev is Jev's answer (probabilities, verdict), a JSON object; required
	// unless rejecting on a failed check.
	Jev    json.RawMessage `json:"jev,omitempty"`
	Reason string          `json:"reason,omitempty"`
}

func (r *AIKitReview) check() error {
	if err := checkKitMachine(&r.Machine, ""); err != nil {
		return err
	}
	if r.ID <= 0 {
		return invalid("id is required")
	}
	if !slices.Contains([]string{KitApprove, KitReject, KitWait}, r.Outcome) {
		return invalid("outcome must be approve, reject or wait")
	}
	if err := checkJSONObject(r.Report, "report", MaxAIKitReportBytes, true); err != nil {
		return err
	}
	if err := checkJSONObject(r.Jev, "jev", maxAIKitJevBytes, r.Outcome != KitReject); err != nil {
		return err
	}
	return checkKitText(&r.Reason, "reason", maxAIKitReason, r.Outcome == KitReject)
}

// ReviewAIKit records a machine's review of a proposal of v no machine
// checked yet, once per opID, and approves or rejects it as r says (wait
// leaves it for the user). ErrKitNotPending when it is decided or checked.
func (s *Service) ReviewAIKit(ctx context.Context, v Viewer, r AIKitReview, opID string) (AIKitVersion, error) {
	if v.guest() {
		return AIKitVersion{}, ErrForbidden
	}
	if err := r.check(); err != nil {
		return AIKitVersion{}, err
	}
	return writeOnce(ctx, s, v, opID, "review_ai_kit", r, func(tx pgx.Tx) (AIKitVersion, error) {
		k, err := lockKitProposal(ctx, tx, v.UserID, r.ID)
		if err != nil {
			return AIKitVersion{}, err
		}
		if k.status != KitProposed || k.checked {
			return AIKitVersion{}, fmt.Errorf("%w: it is %s and checked %t", ErrKitNotPending, k.status, k.checked)
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.ai_kit_versions SET check_report = $2, jev = $3, reviewed_by = $4, reason = nullif($5, '')
			WHERE id = $1`, r.ID, jsonParam(r.Report), jsonParam(r.Jev), r.Machine, r.Reason); err != nil {
			return AIKitVersion{}, fmt.Errorf("kb: ai kit review: %w", err)
		}
		switch r.Outcome {
		case KitApprove:
			return s.approveKit(ctx, tx, v.UserID, r.ID, k, "jev")
		case KitReject:
			if _, err := tx.Exec(ctx, `UPDATE kb.ai_kit_versions SET status = 'rejected', decided_at = $2,
				decision = CASE WHEN jev IS NULL THEN NULL ELSE 'jev' END WHERE id = $1`, r.ID, s.now()); err != nil {
				return AIKitVersion{}, fmt.Errorf("kb: ai kit review: %w", err)
			}
		}
		return kitVersionByID(ctx, tx, r.ID)
	})
}

// DecideAIKit is the user's decision on a proposal of v waiting for them,
// once per opID. Only a proposal a machine checked and left waiting may be
// approved (no version ships without the machine's checks); any proposal
// may be rejected. ErrKitNotPending otherwise.
func (s *Service) DecideAIKit(ctx context.Context, v Viewer, id int64, approve bool, reason, opID string) (AIKitVersion, error) {
	if v.guest() {
		return AIKitVersion{}, ErrForbidden
	}
	if err := checkKitText(&reason, "reason", maxAIKitReason, false); err != nil {
		return AIKitVersion{}, err
	}
	req := struct {
		ID      int64  `json:"id"`
		Approve bool   `json:"approve"`
		Reason  string `json:"reason"`
	}{id, approve, reason}
	return writeOnce(ctx, s, v, opID, "decide_ai_kit", req, func(tx pgx.Tx) (AIKitVersion, error) {
		k, err := lockKitProposal(ctx, tx, v.UserID, id)
		if err != nil {
			return AIKitVersion{}, err
		}
		if k.status != KitProposed {
			return AIKitVersion{}, fmt.Errorf("%w: it is %s", ErrKitNotPending, k.status)
		}
		if approve {
			if !k.checked {
				return AIKitVersion{}, fmt.Errorf("%w: no machine has checked it yet", ErrKitNotPending)
			}
			if _, err := tx.Exec(ctx, `UPDATE kb.ai_kit_versions SET reason = coalesce(nullif($2, ''), reason) WHERE id = $1`, id, reason); err != nil {
				return AIKitVersion{}, fmt.Errorf("kb: ai kit decide: %w", err)
			}
			return s.approveKit(ctx, tx, v.UserID, id, k, "owner")
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.ai_kit_versions SET status = 'rejected', decision = 'owner', decided_at = $2,
			reason = coalesce(nullif($3, ''), reason) WHERE id = $1`, id, s.now(), reason); err != nil {
			return AIKitVersion{}, fmt.Errorf("kb: ai kit decide: %w", err)
		}
		return kitVersionByID(ctx, tx, id)
	})
}

// AIKitRollback brings back an older version of a plugin.
type AIKitRollback struct {
	ProposedBy string `json:"proposed_by"`
	Name       string `json:"name"`
	ToVersion  string `json:"to_version"`
}

// RollbackAIKit approves, once per opID, a new version of plugin
// r.Name of v holding the files of its approved version r.ToVersion, one
// patch after the latest. It skips the checks: those files were approved
// once. Proposals made from the old latest are superseded.
func (s *Service) RollbackAIKit(ctx context.Context, v Viewer, r AIKitRollback, opID string) (AIKitVersion, error) {
	if v.guest() {
		return AIKitVersion{}, ErrForbidden
	}
	if err := checkKitMachine(&r.ProposedBy, defaultKitProposer); err != nil {
		return AIKitVersion{}, err
	}
	if !aiKitName.MatchString(r.Name) || !semverPattern.MatchString(r.ToVersion) {
		return AIKitVersion{}, invalid("name must be a plugin's name and to_version x.y.z")
	}
	return writeOnce(ctx, s, v, opID, "rollback_ai_kit", r, func(tx pgx.Tx) (AIKitVersion, error) {
		var latest string
		err := tx.QueryRow(ctx, `SELECT coalesce(latest_version, '') FROM kb.ai_kit_plugins WHERE owner_id = $1 AND name = $2 FOR UPDATE`,
			v.UserID, r.Name).Scan(&latest)
		if errors.Is(err, pgx.ErrNoRows) {
			return AIKitVersion{}, ErrNotFound
		}
		if err != nil {
			return AIKitVersion{}, fmt.Errorf("kb: ai kit rollback: %w", err)
		}
		if r.ToVersion == latest {
			return AIKitVersion{}, invalid("%s is already the latest version", latest)
		}
		var old []byte
		var files int
		err = tx.QueryRow(ctx, `SELECT bundle, files FROM kb.ai_kit_versions WHERE owner_id = $1 AND name = $2 AND version = $3`,
			v.UserID, r.Name, r.ToVersion).Scan(&old, &files)
		if errors.Is(err, pgx.ErrNoRows) {
			return AIKitVersion{}, ErrNotFound
		}
		if err != nil {
			return AIKitVersion{}, fmt.Errorf("kb: ai kit rollback: %w", err)
		}
		version, err := nextAIKitVersion(latest, "patch")
		if err != nil {
			return AIKitVersion{}, err
		}
		content, err := unpackAIKit(old)
		if err != nil {
			return AIKitVersion{}, err
		}
		bundle, desc, err := numberedBundle(content, version)
		if err != nil {
			return AIKitVersion{}, err
		}
		now := s.now()
		var id int64
		if err := tx.QueryRow(ctx, `INSERT INTO kb.ai_kit_versions (owner_id, name, version, status, bundle, sha256, size, files, base_version,
				bump, summary, proposed_by, decision, rollback_of, proposed_at, decided_at)
			VALUES ($1, $2, $3, 'approved', $4, $5, $6, $7, $8, 'patch', $9, $10, 'rollback', $11, $12, $12) RETURNING id`,
			v.UserID, r.Name, version, bundle, bundleSum(bundle), len(bundle), files, latest, "Rollback to "+r.ToVersion,
			r.ProposedBy, r.ToVersion, now).Scan(&id); err != nil {
			return AIKitVersion{}, fmt.Errorf("kb: ai kit rollback: %w", err)
		}
		if err := s.makeKitLatest(ctx, tx, v.UserID, r.Name, latest, version, desc, id); err != nil {
			return AIKitVersion{}, err
		}
		return kitVersionByID(ctx, tx, id)
	})
}

// DeleteAIKitPlugin marks plugin name of v deleted, once per opID, so every
// machine removes it; its versions stay, and its waiting proposals are
// rejected. An approved proposal or a rollback brings it back.
func (s *Service) DeleteAIKitPlugin(ctx context.Context, v Viewer, name, opID string) error {
	if v.guest() {
		return ErrForbidden
	}
	_, err := writeOnce(ctx, s, v, opID, "delete_ai_kit_plugin", name, func(tx pgx.Tx) (bool, error) {
		now := s.now()
		tag, err := tx.Exec(ctx, `UPDATE kb.ai_kit_plugins SET deleted = true, updated_at = $3 WHERE owner_id = $1 AND name = $2`, v.UserID, name, now)
		if err != nil {
			return false, fmt.Errorf("kb: ai kit delete: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return false, ErrNotFound
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.ai_kit_versions SET status = 'rejected', reason = 'deleted', decided_at = $3
			WHERE owner_id = $1 AND name = $2 AND status = 'proposed'`, v.UserID, name, now); err != nil {
			return false, fmt.Errorf("kb: ai kit delete: %w", err)
		}
		return true, nil
	})
	return err
}

// ------------------------------------------------------------ publishing

// AIKitRelease is the latest version of one plugin as the marketplace
// should hold it.
type AIKitRelease struct {
	Name        string `json:"name"`
	Scope       string `json:"scope"`
	Repo        string `json:"repo,omitempty"`
	Description string `json:"description"`
	// Deleted: remove the plugin from the marketplace.
	Deleted bool   `json:"deleted,omitempty"`
	Version string `json:"version"`
	Status  string `json:"status"`
	SHA256  string `json:"sha256"`
	// Files are given for a version approved but not published yet.
	Files []AIKitFile `json:"files,omitempty"`
}

// AIKitPublishClaim answers a claim of the publish lease.
type AIKitPublishClaim struct {
	Lease      bool      `json:"lease"`
	LeaseUntil time.Time `json:"lease_until,omitzero"`
	// Plugins are every plugin with an approved version, while the lease is held.
	Plugins []AIKitRelease `json:"plugins"`
}

// ClaimAIKitPublish gives machine of v the publish lease when no other
// machine holds a live one (or keeps it), and then every plugin's latest
// version, with the files of those not published yet.
func (s *Service) ClaimAIKitPublish(ctx context.Context, v Viewer, machine string) (AIKitPublishClaim, error) {
	if v.guest() {
		return AIKitPublishClaim{}, ErrForbidden
	}
	if err := checkKitMachine(&machine, ""); err != nil {
		return AIKitPublishClaim{}, err
	}
	out := AIKitPublishClaim{Plugins: []AIKitRelease{}}
	err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
		if err := s.writer(ctx, tx, v); err != nil {
			return err
		}
		now := s.now()
		var holder string
		var until time.Time
		err := tx.QueryRow(ctx, `INSERT INTO kb.ai_kit_publish_lease AS l (owner_id, machine, until) VALUES ($1, $2, $3)
			ON CONFLICT (owner_id) DO UPDATE SET machine = $2, until = $3 WHERE l.machine = $2 OR l.until <= $4
			RETURNING machine, until`, v.UserID, machine, now.Add(AIKitPublishLeaseTTL), now).Scan(&holder, &until)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("kb: ai kit lease: %w", err)
		}
		out.Lease, out.LeaseUntil = holder == machine, until
		rows, err := tx.Query(ctx, `SELECT p.name, p.scope, coalesce(p.repo, ''), p.description, p.deleted, v.version, v.status, v.sha256,
				CASE WHEN v.status = 'approved' AND NOT p.deleted THEN v.bundle END
			FROM kb.ai_kit_plugins p JOIN kb.ai_kit_versions v ON v.owner_id = p.owner_id AND v.name = p.name AND v.version = p.latest_version
			WHERE p.owner_id = $1 ORDER BY p.name`, v.UserID)
		if err != nil {
			return fmt.Errorf("kb: ai kit releases: %w", err)
		}
		type row struct {
			r      AIKitRelease
			bundle []byte
		}
		got, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
			var x row
			err := r.Scan(&x.r.Name, &x.r.Scope, &x.r.Repo, &x.r.Description, &x.r.Deleted, &x.r.Version, &x.r.Status, &x.r.SHA256, &x.bundle)
			return x, err
		})
		if err != nil {
			return fmt.Errorf("kb: ai kit releases: %w", err)
		}
		for _, x := range got {
			if x.bundle != nil {
				if x.r.Files, err = unpackAIKit(x.bundle); err != nil {
					return err
				}
			}
			out.Plugins = append(out.Plugins, x.r)
		}
		return nil
	})
	return out, err
}

// AIKitRef names one version of a plugin.
type AIKitRef struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// AIKitPublish is what the lease holder pushed into the marketplace.
type AIKitPublish struct {
	Machine string `json:"machine"`
	// Commit is the marketplace repository's commit holding them.
	Commit   string     `json:"commit"`
	Versions []AIKitRef `json:"versions"`
}

// AIKitPublished marks, once per opID, the approved versions p names
// published in p.Commit and gives the lease back; only the machine holding
// a live lease may (else ErrKitNotPublisher). A version already published
// is left as it is. It returns how many it marked.
func (s *Service) AIKitPublished(ctx context.Context, v Viewer, p AIKitPublish, opID string) (int, error) {
	if v.guest() {
		return 0, ErrForbidden
	}
	if err := checkKitMachine(&p.Machine, ""); err != nil {
		return 0, err
	}
	if !gitCommitID.MatchString(p.Commit) {
		return 0, invalid("commit must be a git commit id in lower-case hex")
	}
	if len(p.Versions) > MaxAIKitPlugins {
		return 0, invalid("at most %d versions", MaxAIKitPlugins)
	}
	for _, ref := range p.Versions {
		if !aiKitName.MatchString(ref.Name) || !semverPattern.MatchString(ref.Version) {
			return 0, invalid("each version names a plugin and its x.y.z version")
		}
	}
	return writeOnce(ctx, s, v, opID, "publish_ai_kit", p, func(tx pgx.Tx) (int, error) {
		now := s.now()
		var holder string
		var until time.Time
		err := tx.QueryRow(ctx, `SELECT machine, until FROM kb.ai_kit_publish_lease WHERE owner_id = $1 FOR UPDATE`, v.UserID).Scan(&holder, &until)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && (holder != p.Machine || !until.After(now))) {
			return 0, ErrKitNotPublisher
		}
		if err != nil {
			return 0, fmt.Errorf("kb: ai kit publish: %w", err)
		}
		marked := 0
		for _, ref := range p.Versions {
			var status string
			err := tx.QueryRow(ctx, `SELECT status FROM kb.ai_kit_versions WHERE owner_id = $1 AND name = $2 AND version = $3 FOR UPDATE`,
				v.UserID, ref.Name, ref.Version).Scan(&status)
			if errors.Is(err, pgx.ErrNoRows) {
				return 0, fmt.Errorf("%w: %s %s", ErrNotFound, ref.Name, ref.Version)
			}
			if err != nil {
				return 0, fmt.Errorf("kb: ai kit publish: %w", err)
			}
			if status == KitPublished {
				continue
			}
			if _, err := tx.Exec(ctx, `UPDATE kb.ai_kit_versions SET status = 'published', publish_commit = $4, published_at = $5
				WHERE owner_id = $1 AND name = $2 AND version = $3`, v.UserID, ref.Name, ref.Version, p.Commit, now); err != nil {
				return 0, fmt.Errorf("kb: ai kit publish: %w", err)
			}
			marked++
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.ai_kit_publish_lease SET until = $2 WHERE owner_id = $1`, v.UserID, now); err != nil {
			return 0, fmt.Errorf("kb: ai kit publish: %w", err)
		}
		return marked, nil
	})
}

// ------------------------------------------------------------ machines

// AIKitMachine is what one machine last said it runs.
type AIKitMachine struct {
	Machine string `json:"machine"`
	// Report is the machine's own JSON object (plugins and versions
	// installed, marketplace, third-party plugins and skills).
	Report     json.RawMessage `json:"report"`
	ReportedAt time.Time       `json:"reported_at"`
	// Publisher: the machine holds a live publish lease.
	Publisher bool `json:"publisher,omitempty"`
}

// ReportAIKitMachine keeps what machine of v runs now, replacing its last
// report.
func (s *Service) ReportAIKitMachine(ctx context.Context, v Viewer, machine string, report json.RawMessage) error {
	if v.guest() {
		return ErrForbidden
	}
	if err := checkKitMachine(&machine, ""); err != nil {
		return err
	}
	if err := checkJSONObject(report, "report", MaxAIKitReportBytes, true); err != nil {
		return err
	}
	return s.write(ctx, OpContent, func(tx pgx.Tx) error {
		if err := s.writer(ctx, tx, v); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO kb.ai_kit_machines (owner_id, machine, report, reported_at) VALUES ($1, $2, $3, $4)
			ON CONFLICT (owner_id, machine) DO UPDATE SET report = $3, reported_at = $4`, v.UserID, machine, jsonParam(report), s.now()); err != nil {
			return fmt.Errorf("kb: ai kit machine: %w", err)
		}
		return nil
	})
}

// AIKitMachines lists the machines of v that reported, the latest first.
func (s *Service) AIKitMachines(ctx context.Context, v Viewer) ([]AIKitMachine, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	out := []AIKitMachine{}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT m.machine, m.report, m.reported_at, coalesce(l.machine = m.machine AND l.until > $2, false)
			FROM kb.ai_kit_machines m LEFT JOIN kb.ai_kit_publish_lease l ON l.owner_id = m.owner_id
			WHERE m.owner_id = $1 ORDER BY m.reported_at DESC, m.machine`, sc.viewer, s.now())
		if err != nil {
			return fmt.Errorf("kb: ai kit machines: %w", err)
		}
		out, err = pgx.CollectRows(rows, pgx.RowToStructByPos[AIKitMachine])
		if err != nil {
			return fmt.Errorf("kb: ai kit machines: %w", err)
		}
		return nil
	})
	if out == nil {
		out = []AIKitMachine{}
	}
	return out, err
}
