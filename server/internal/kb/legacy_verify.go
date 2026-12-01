package kb

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// VerifyImport compares schema kb with the snapshot it was imported from,
// table by table: the rows the plan of that snapshot holds (UUIDs, owners,
// scopes, states, versions, Markdown hashes, files, links and share links),
// read back from the database, plus checks against the source itself (each
// owner's sub, each document's content hash, each object's SHA-256, the
// search index and the extraction queue). Any difference fails it. When it
// passes in frozen, the run is marked verified, which the move to chat-read
// requires.

// TableCheck compares one table: counts and hashes of the canonical lines,
// and the keys of the rows that differ (at most maxListed of each kind).
type TableCheck struct {
	Expected     int      `json:"expected"`
	Actual       int      `json:"actual"`
	ExpectedHash string   `json:"expected_hash"`
	ActualHash   string   `json:"actual_hash"`
	Missing      []string `json:"missing,omitempty"`
	Extra        []string `json:"extra,omitempty"`
	Differ       []string `json:"differ,omitempty"`
}

// VerifyResult is the outcome of VerifyImport, in counts, hashes and ids.
type VerifyResult struct {
	Snapshot string                `json:"snapshot"`
	OK       bool                  `json:"ok"`
	Marked   bool                  `json:"marked_verified"`
	Tables   map[string]TableCheck `json:"tables"`
	Objects  struct {
		Checked int `json:"checked"`
		Bad     int `json:"bad"`
	} `json:"objects"`
	// Problems are the failed checks, by id and kind only.
	Problems []string `json:"problems"`
}

const maxListed = 20

// keyFields is how many leading fields of a table's line identify its row.
var keyFields = map[string]int{"tags": 2, "pins": 2, "reading_progress": 2, "article_images": 2}

// VerifyImport runs the verification against snap, the source read again.
func (s *Service) VerifyImport(ctx context.Context, snap *LegacySnapshot) (VerifyResult, error) {
	res := VerifyResult{Problems: []string{}}
	problem := func(format string, args ...any) { res.Problems = append(res.Problems, fmt.Sprintf(format, args...)) }

	var stored string
	var state string
	var record []byte
	var at time.Time
	err := s.pool.QueryRow(ctx, `SELECT snapshot, state, report, imported_at FROM kb.import_runs WHERE id = 1`).Scan(&stored, &state, &record, &at)
	if errors.Is(err, pgx.ErrNoRows) {
		return res, errors.New("kb: schema kb holds no import")
	}
	if err != nil {
		return res, fmt.Errorf("kb: import run: %w", err)
	}
	res.Snapshot = stored
	if state != "done" {
		problem("the import is %s, not done", state)
	}
	id, err := snap.ID()
	if err != nil {
		return res, err
	}
	if id != stored {
		problem("the source is snapshot %s, the import was of %s (the source changed since)", id, stored)
	}
	var rec importRecord
	if err := json.Unmarshal(record, &rec); err != nil {
		return res, fmt.Errorf("kb: import report: %w", err)
	}
	rec.Policy.At = at
	accounts, err := importAccounts(ctx, s.pool, s.tenantID, snap, rec.Policy.OwnerSub)
	if err != nil {
		return res, err
	}
	p, err := planImport(snap, accounts, rec.Policy)
	if err != nil {
		return res, fmt.Errorf("kb: plan the snapshot again: %w", err)
	}
	for _, t := range importTables {
		if rec.Summary.Hashes[t] != p.summary.Hashes[t] {
			problem("table %s: the import recorded hash %s, the snapshot gives %s", t, rec.Summary.Hashes[t], p.summary.Hashes[t])
		}
	}

	actual, err := s.importedLines(ctx, at)
	if err != nil {
		return res, err
	}
	expected := p.tableLines()
	res.Tables = map[string]TableCheck{}
	for _, t := range importTables {
		c := compareLines(t, expected[t], actual[t])
		res.Tables[t] = c
		if len(c.Missing)+len(c.Extra)+len(c.Differ) > 0 || c.ExpectedHash != c.ActualHash {
			problem("table %s differs: %d expected, %d found, %d missing, %d extra, %d changed", t, c.Expected, c.Actual,
				len(c.Missing), len(c.Extra), len(c.Differ))
		}
	}

	if err := s.verifyAgainstSource(ctx, snap, rec.Policy.OwnerSub, problem); err != nil {
		return res, err
	}
	if err := s.verifyObjects(ctx, &res, problem); err != nil {
		return res, err
	}
	res.OK = len(res.Problems) == 0
	if !res.OK {
		return res, nil
	}
	sw, err := ReadSwitch(s.statePath)
	if err == nil && sw.AllowsWrite(OpImport) {
		err = s.write(ctx, OpImport, func(tx pgx.Tx) error {
			tag, err := tx.Exec(ctx, `UPDATE kb.import_runs SET verified_at = $2 WHERE id = 1 AND snapshot = $1 AND state = 'done'`, stored, s.now())
			if err == nil && tag.RowsAffected() == 1 {
				res.Marked = true
			}
			return err
		})
		if err != nil {
			return res, fmt.Errorf("kb: mark verified: %w", err)
		}
	}
	return res, nil
}

// compareLines compares a table's expected and actual lines by row key.
func compareLines(table string, expected, actual []string) TableCheck {
	c := TableCheck{Expected: len(expected), Actual: len(actual), ExpectedHash: hashLines(expected), ActualHash: hashLines(actual)}
	n := keyFields[table]
	if n == 0 {
		n = 1
	}
	key := func(line string) string {
		parts := strings.SplitN(line, "|", n+1)
		return strings.Join(parts[:min(n, len(parts))], "|")
	}
	want := map[string]string{}
	for _, l := range expected {
		want[key(l)] = l
	}
	got := map[string]string{}
	for _, l := range actual {
		got[key(l)] = l
	}
	add := func(list *[]string, k string) {
		if len(*list) < maxListed {
			*list = append(*list, strings.SplitN(k, "|", 2)[0])
		}
	}
	for _, k := range sortedKeys(want) {
		g, ok := got[k]
		switch {
		case !ok:
			add(&c.Missing, k)
		case g != want[k]:
			add(&c.Differ, k)
		}
	}
	for _, k := range sortedKeys(got) {
		if _, ok := want[k]; !ok {
			add(&c.Extra, k)
		}
	}
	return c
}

func sortedKeys(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

// importedLines reads every imported table back as canonical lines. A share
// link revoked exactly at the import's time is one the import revoked.
func (s *Service) importedLines(ctx context.Context, at time.Time) (map[string][]string, error) {
	out := map[string][]string{}
	type query struct {
		table, sql string
		scan       func(pgx.Rows) (string, error)
	}
	str := func(p *string) string {
		if p == nil {
			return ""
		}
		return *p
	}
	queries := []query{
		{"collections", `SELECT id::text, owner_id, parent_id::text, name, sort_order, purpose, created_at FROM kb.collections WHERE tenant_id = $1`,
			func(r pgx.Rows) (string, error) {
				var c importCollection
				var parent, purpose *string
				err := r.Scan(&c.ID, &c.Owner, &parent, &c.Name, &c.SortOrder, &purpose, &c.CreatedAt)
				c.Parent, c.Purpose = str(parent), str(purpose)
				return c.line(), err
			}},
		{"documents", `SELECT id::text, owner_id, scope, collection_id::text, title, kind, lang, translation_group_id::text, is_public, indexable,
			sort_order, created_at, updated_at, deleted_at FROM kb.documents WHERE tenant_id = $1`,
			func(r pgx.Rows) (string, error) {
				var d importDocument
				var collection, group *string
				err := r.Scan(&d.ID, &d.Owner, &d.Scope, &collection, &d.Title, &d.Kind, &d.Lang, &group, &d.Public, &d.Indexable,
					&d.SortOrder, &d.CreatedAt, &d.UpdatedAt, &d.DeletedAt)
				d.Collection, d.TranslationGroup = str(collection), str(group)
				return d.line(), err
			}},
		{"versions", `SELECT v.id::text, v.document_id::text, v.version, v.title, v.markdown, v.file_id::text, v.author_id, v.via, v.ai_made,
			v.summary, v.restored_from, v.content_hash, v.created_at FROM kb.versions v JOIN kb.documents d ON d.id = v.document_id WHERE d.tenant_id = $1`,
			func(r pgx.Rows) (string, error) {
				var v importVersion
				var file *string
				err := r.Scan(&v.ID, &v.Document, &v.Version, &v.Title, &v.Markdown, &file, &v.Author, &v.Via, &v.AIMade,
					&v.Summary, &v.RestoredFrom, &v.ContentHash, &v.CreatedAt)
				v.FileID = str(file)
				return v.line(), err
			}},
		{"tags", `SELECT t.document_id::text, t.tag FROM kb.tags t JOIN kb.documents d ON d.id = t.document_id WHERE d.tenant_id = $1`,
			func(r pgx.Rows) (string, error) {
				var t importTag
				err := r.Scan(&t.Document, &t.Tag)
				return t.line(), err
			}},
		{"links", `SELECT l.id::text, l.source_id::text, coalesce(l.target_id::text, ''), l.target_title, l.kind, l.label, l.created_at
			FROM kb.links l JOIN kb.documents d ON d.id = l.source_id WHERE d.tenant_id = $1`,
			func(r pgx.Rows) (string, error) {
				var l importLink
				err := r.Scan(&l.ID, &l.Source, &l.Target, &l.TargetTitle, &l.Kind, &l.Label, &l.CreatedAt)
				return l.line(), err
			}},
		{"pins", `SELECT p.user_id, p.document_id::text, p.created_at FROM kb.pins p JOIN kb.documents d ON d.id = p.document_id WHERE d.tenant_id = $1`,
			func(r pgx.Rows) (string, error) {
				var p importPin
				err := r.Scan(&p.User, &p.Document, &p.CreatedAt)
				return p.line(), err
			}},
		{"reading_progress", `SELECT p.user_id, p.document_id::text, p.progress, p.anchor, p.updated_at FROM kb.reading_progress p
			JOIN kb.documents d ON d.id = p.document_id WHERE d.tenant_id = $1`,
			func(r pgx.Rows) (string, error) {
				var p importReading
				var progress int16
				err := r.Scan(&p.User, &p.Document, &progress, &p.Anchor, &p.UpdatedAt)
				p.Progress = int(progress)
				return p.line(), err
			}},
		{"memory_undos", `SELECT m.token_hash, m.user_id, m.document_id::text, m.action, m.previous_version, m.written_version, m.line,
			m.expires_at, m.used_at, m.created_at FROM kb.memory_undos m JOIN kb.documents d ON d.id = m.document_id WHERE d.tenant_id = $1`,
			func(r pgx.Rows) (string, error) {
				var m importMemoryUndo
				err := r.Scan(&m.TokenHash, &m.User, &m.Document, &m.Action, &m.PreviousVersion, &m.WrittenVersion, &m.Line,
					&m.ExpiresAt, &m.UsedAt, &m.CreatedAt)
				return m.line(), err
			}},
		{"memory_settings", `SELECT m.user_id, m.paused, m.sensitive FROM kb.memory_settings m JOIN public.users u ON u.id = m.user_id WHERE u.tenant_id = $1`,
			func(r pgx.Rows) (string, error) {
				var m importMemorySetting
				err := r.Scan(&m.User, &m.Paused, &m.Sensitive)
				return m.line(), err
			}},
		{"share_links", `SELECT l.id::text, l.document_id::text, l.token_hash, l.last4, l.created_by, l.expires_at, l.revoked_at, l.created_at
			FROM kb.share_links l JOIN kb.documents d ON d.id = l.document_id WHERE d.tenant_id = $1`,
			func(r pgx.Rows) (string, error) {
				var l importShareLink
				err := r.Scan(&l.ID, &l.Document, &l.TokenHash, &l.Last4, &l.CreatedBy, &l.ExpiresAt, &l.RevokedAt, &l.CreatedAt)
				if l.RevokedAt != nil && l.RevokedAt.Equal(at) {
					l.RevokedAt, l.RevokedByImport = nil, true
				}
				return l.line(), err
			}},
		{"files", `SELECT id::text, owner_id, coalesce(document_id::text, ''), original_name, sha256, size, created_at FROM kb.files WHERE tenant_id = $1`,
			func(r pgx.Rows) (string, error) {
				var f importFile
				err := r.Scan(&f.ID, &f.Owner, &f.Document, &f.Name, &f.SHA256, &f.Size, &f.CreatedAt)
				return f.line(), err
			}},
		{"article_images", `SELECT i.document_id::text, i.legacy_path, i.file_id::text FROM kb.article_images i
			JOIN kb.documents d ON d.id = i.document_id WHERE d.tenant_id = $1`,
			func(r pgx.Rows) (string, error) {
				var a importArticleImage
				err := r.Scan(&a.Document, &a.Path, &a.FileID)
				return a.line(), err
			}},
	}
	for _, q := range queries {
		rows, err := s.pool.Query(ctx, q.sql, s.tenantID)
		if err != nil {
			return nil, fmt.Errorf("kb: read %s: %w", q.table, err)
		}
		for rows.Next() {
			line, err := q.scan(rows)
			if err != nil {
				rows.Close()
				return nil, fmt.Errorf("kb: read %s: %w", q.table, err)
			}
			out[q.table] = append(out[q.table], line)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, fmt.Errorf("kb: read %s: %w", q.table, err)
		}
	}
	return out, nil
}

// verifyAgainstSource checks what the plan does not decide: each document's
// owner is the account of its author's sub (the owner for the system
// account), the latest version keeps the source's content hash, every file
// is ready, every document is indexed under the current rules at its latest
// version, and the text of every document file is queued or extracted.
func (s *Service) verifyAgainstSource(ctx context.Context, snap *LegacySnapshot, ownerSub string, problem func(string, ...any)) error {
	subOf := map[string]string{}
	for _, u := range snap.Users {
		subOf[u.ID] = u.Sub
	}
	type row struct {
		sub, hash string
	}
	got := map[string]row{}
	rows, err := s.pool.Query(ctx, `
		SELECT d.id::text, u.idp_sub, v.content_hash FROM kb.documents d
		JOIN public.users u ON u.id = d.owner_id
		JOIN LATERAL (SELECT content_hash FROM kb.versions WHERE document_id = d.id ORDER BY version DESC LIMIT 1) v ON true
		WHERE d.tenant_id = $1`, s.tenantID)
	if err != nil {
		return fmt.Errorf("kb: verify owners: %w", err)
	}
	for rows.Next() {
		var id string
		var r row
		if err := rows.Scan(&id, &r.sub, &r.hash); err != nil {
			rows.Close()
			return fmt.Errorf("kb: verify owners: %w", err)
		}
		got[id] = r
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("kb: verify owners: %w", err)
	}
	fileHash := map[string]string{}
	for _, f := range snap.Files {
		fileHash[f.ID] = f.SHA256
	}
	latestFile := map[string]string{}
	latestVersion := map[string]int{}
	for _, v := range snap.Versions {
		if v.Version > latestVersion[v.DocumentID] {
			latestVersion[v.DocumentID] = v.Version
			latestFile[v.DocumentID] = v.FileID
		}
	}
	for _, d := range snap.Documents {
		r, ok := got[d.ID]
		if !ok {
			problem("document %s is missing", d.ID)
			continue
		}
		want := subOf[d.AuthorID]
		if want == LegacySystemSub {
			want = ownerSub
		}
		if r.sub != want {
			problem("document %s belongs to another account than its author's sub", d.ID)
		}
		wantHash := d.ContentHash
		if f := latestFile[d.ID]; f != "" {
			wantHash = fileHash[f]
		}
		if wantHash != "" && r.hash != wantHash {
			problem("document %s: the latest version's content hash differs from the source", d.ID)
		}
	}

	var notReady, stale, docs, queued, wantQueued int
	if err := s.pool.QueryRow(ctx, `SELECT
			(SELECT count(*) FROM kb.files WHERE tenant_id = $1 AND state <> 'ready'),
			(SELECT count(*) FROM kb.documents d LEFT JOIN kb.search_state st ON st.document_id = d.id
				WHERE d.tenant_id = $1 AND (st.document_id IS NULL OR st.rules <> $2
					OR st.version <> (SELECT max(version) FROM kb.versions WHERE document_id = d.id))),
			(SELECT count(*) FROM kb.documents WHERE tenant_id = $1),
			(SELECT count(*) FROM kb.extractions e JOIN kb.files f ON f.id = e.file_id WHERE f.tenant_id = $1),
			(SELECT count(*) FROM kb.files f WHERE f.tenant_id = $1 AND f.document_id IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM kb.article_images i WHERE i.file_id = f.id))`,
		s.tenantID, searchRules).Scan(&notReady, &stale, &docs, &queued, &wantQueued); err != nil {
		return fmt.Errorf("kb: verify index: %w", err)
	}
	if notReady > 0 {
		problem("%d files are not ready", notReady)
	}
	if stale > 0 {
		problem("%d of %d documents are not indexed at their latest version", stale, docs)
	}
	if queued != wantQueued {
		problem("%d file texts are queued or extracted, %d expected", queued, wantQueued)
	}
	return nil
}

// verifyObjects reads every ready file's object and compares its SHA-256.
func (s *Service) verifyObjects(ctx context.Context, res *VerifyResult, problem func(string, ...any)) error {
	fs, err := s.fileStore()
	if err != nil {
		return err
	}
	rows, err := s.pool.Query(ctx, `SELECT id::text, object_key, sha256, size FROM kb.files WHERE tenant_id = $1 ORDER BY id`, s.tenantID)
	if err != nil {
		return fmt.Errorf("kb: verify objects: %w", err)
	}
	type obj struct {
		id, key, sha string
		size         int64
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (obj, error) {
		var o obj
		return o, r.Scan(&o.id, &o.key, &o.sha, &o.size)
	})
	if err != nil {
		return fmt.Errorf("kb: verify objects: %w", err)
	}
	for _, o := range list {
		res.Objects.Checked++
		sum, size, err := objectSum(ctx, fs, o.key)
		if err != nil || sum != o.sha || size != o.size {
			res.Objects.Bad++
			reason := "differs from its SHA-256 or size"
			if err != nil {
				reason = "cannot be read"
			}
			problem("file %s: the object %s", o.id, reason)
		}
	}
	return nil
}

func objectSum(ctx context.Context, fs *fileStore, key string) (string, int64, error) {
	r, err := fs.objects.Get(ctx, key, 0, -1)
	if err != nil {
		return "", 0, err
	}
	defer func() { _ = r.Close() }()
	h := sha256.New()
	n, err := io.Copy(h, r)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// importStateOf reads the import run's state for reports (empty: none).
func importStateOf(ctx context.Context, q rowQuerier) (string, error) {
	var state string
	err := q.QueryRow(ctx, `SELECT state || CASE WHEN verified_at IS NOT NULL THEN '+verified' ELSE '' END FROM kb.import_runs WHERE id = 1`).Scan(&state)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return state, err
}

// ImportState is the state of the import in schema kb: empty, running,
// done, done+verified or void.
func (s *Service) ImportState(ctx context.Context) (string, error) {
	st, err := importStateOf(ctx, s.pool)
	if err != nil {
		return "", fmt.Errorf("kb: import run: %w", err)
	}
	return st, nil
}
