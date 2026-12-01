package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

// The import of the previous knowledge base (planImport) into schema kb. It
// runs only while the switch is frozen without a hold (OpImport), only into a
// schema that holds nothing yet, and only from the snapshot the owner
// approved. Back in legacy the import is void (voidImport, called by Change):
// it is never served or continued, and a new one goes into a clean schema
// (SetAsideImport).

// ImportSource is a snapshot and where the bytes of its files and images
// are read from.
type ImportSource struct {
	Snapshot *LegacySnapshot
	// OpenFile opens a stored file by its legacy storage key.
	OpenFile func(storageKey string) (io.ReadCloser, error)
	// OpenImage opens an article image by its address (LegacyImagePrefix…).
	OpenImage func(path string) (io.ReadCloser, error)
}

// ImportResult is what a dry run or an import reports.
type ImportResult struct {
	Snapshot string        `json:"snapshot"`
	Policy   ImportPolicy  `json:"policy"`
	Summary  ImportSummary `json:"summary"`
	Review   ImportReview  `json:"-"`
	// Duration of the import itself (zero for a dry run).
	Duration time.Duration `json:"duration_ns"`
}

// importRecord is what kb.import_runs.report keeps: the policy (so verify
// decides as the import did) and the summary.
type importRecord struct {
	Policy  ImportPolicy  `json:"policy"`
	Summary ImportSummary `json:"summary"`
}

// importAccounts returns the chat user of each sub the snapshot (and the
// owner) names that is active in the tenant.
func importAccounts(ctx context.Context, q interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}, tenantID string, snap *LegacySnapshot, owner string) (map[string]int64, error) {
	subs := []string{owner}
	for _, u := range snap.Users {
		subs = append(subs, u.Sub)
	}
	rows, err := q.Query(ctx, `SELECT idp_sub, id FROM public.users
		WHERE tenant_id = $1 AND idp_sub = ANY($2::text[]) AND deletion_requested_at IS NULL AND deleted_at IS NULL`, tenantID, subs)
	if err != nil {
		return nil, fmt.Errorf("kb: import accounts: %w", err)
	}
	defer rows.Close()
	out := map[string]int64{}
	for rows.Next() {
		var sub string
		var id int64
		if err := rows.Scan(&sub, &id); err != nil {
			return nil, fmt.Errorf("kb: import accounts: %w", err)
		}
		out[sub] = id
	}
	return out, rows.Err()
}

// PlanImport is the dry run: it reads the chat accounts and works out the
// import without writing anything.
func (s *Service) PlanImport(ctx context.Context, snap *LegacySnapshot, pol ImportPolicy) (ImportResult, error) {
	id, err := snap.ID()
	if err != nil {
		return ImportResult{}, err
	}
	accounts, err := importAccounts(ctx, s.pool, s.tenantID, snap, pol.OwnerSub)
	if err != nil {
		return ImportResult{}, err
	}
	p, err := planImport(snap, accounts, pol)
	if err != nil {
		return ImportResult{Snapshot: id}, err
	}
	return ImportResult{Snapshot: id, Policy: pol, Summary: p.summary, Review: p.review}, nil
}

// importFileBytes is a file of the plan received and checked.
type importFileBytes struct {
	row      importFile
	sp       *spooled
	mime     string
	pdfCheck *string
	key      string
	uploadID string
}

// Import writes the snapshot into schema kb. want is the snapshot id the
// owner approved (from the dry run); any other source is refused. Files
// go first as pending rows, then their objects, then everything else and
// the files turn ready in one transaction; the search index is written in
// that transaction and the text of every document file is queued.
func (s *Service) Import(ctx context.Context, src ImportSource, pol ImportPolicy, want string) (ImportResult, error) {
	started := time.Now()
	fs, err := s.fileStore()
	if err != nil {
		return ImportResult{}, err
	}
	id, err := src.Snapshot.ID()
	if err != nil {
		return ImportResult{}, err
	}
	if id != want {
		return ImportResult{Snapshot: id}, stop("the source is snapshot %s, not the approved %s", id, want)
	}
	sw, err := ReadSwitch(s.statePath)
	if err != nil {
		return ImportResult{}, err
	}
	if !sw.AllowsWrite(OpImport) {
		return ImportResult{}, fmt.Errorf("%w: the import needs state frozen without a hold (state %s, hold %t)", ErrClosed, sw.State, sw.Hold)
	}
	accounts, err := importAccounts(ctx, s.pool, s.tenantID, src.Snapshot, pol.OwnerSub)
	if err != nil {
		return ImportResult{}, err
	}
	p, err := planImport(src.Snapshot, accounts, pol)
	if err != nil {
		return ImportResult{Snapshot: id}, err
	}

	// Receive and check every file before any row exists.
	received := make([]*importFileBytes, 0, len(p.files))
	defer func() {
		for _, f := range received {
			f.sp.remove()
		}
	}()
	var total int64
	for _, f := range p.files {
		fb, err := receiveImportFile(fs, src, f)
		if err != nil {
			return ImportResult{Snapshot: id}, err
		}
		received = append(received, fb)
		total += fb.sp.size
	}
	if err := fs.checkSpace(2 * total); err != nil {
		return ImportResult{Snapshot: id}, err
	}
	for _, f := range received {
		f.key = "kb/" + f.row.ID
		if f.uploadID, err = fs.objects.CreateMultipart(ctx, f.key); err != nil {
			s.abortUploads(ctx, received)
			return ImportResult{Snapshot: id}, fmt.Errorf("kb: start object: %w", err)
		}
	}

	record, err := json.Marshal(importRecord{Policy: pol, Summary: p.summary})
	if err != nil {
		s.abortUploads(ctx, received)
		return ImportResult{}, fmt.Errorf("kb: import report: %w", err)
	}
	// 1. The run and the pending files.
	err = s.write(ctx, OpImport, func(tx pgx.Tx) error {
		if err := importTarget(ctx, tx); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO kb.import_runs (snapshot, state, imported_at, report) VALUES ($1, 'running', $2, $3)`,
			id, pol.At, record); err != nil {
			return fmt.Errorf("kb: import run: %w", err)
		}
		for _, f := range received {
			if err := activeUser(ctx, tx, s.tenantID, f.row.Owner, true); err != nil {
				return fmt.Errorf("kb: import: the owner of file %s: %w", f.row.ID, err)
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO kb.files (id, tenant_id, owner_id, object_key, sha256, original_name, mime, size, state, upload_id, created_at, pdf_check)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10, $11)`,
				f.row.ID, s.tenantID, f.row.Owner, f.key, f.row.SHA256, f.row.Name, f.mime, f.row.Size, f.uploadID, f.row.CreatedAt, f.pdfCheck); err != nil {
				return fmt.Errorf("kb: import file %s: %w", f.row.ID, err)
			}
		}
		return nil
	})
	if err != nil {
		s.abortUploads(ctx, received)
		return ImportResult{Snapshot: id}, err
	}
	// 2. The objects, 3. everything else.
	for _, f := range received {
		if err = writeObject(ctx, fs.objects, f.key, f.uploadID, f.sp); err != nil {
			break
		}
	}
	if err == nil {
		err = s.write(ctx, OpImport, func(tx pgx.Tx) error { return s.writeImport(ctx, tx, p, id, pol, record) })
	}
	if err != nil {
		if cerr := s.discardImport(ctx, id); cerr != nil {
			return ImportResult{Snapshot: id}, fmt.Errorf("%w; cleaning up failed too (set the schema aside before the next import): %w", err, cerr)
		}
		return ImportResult{Snapshot: id}, err
	}
	return ImportResult{Snapshot: id, Policy: pol, Summary: p.summary, Review: p.review, Duration: time.Since(started)}, nil
}

// receiveImportFile spools one file of the plan and checks it: its SHA-256
// and size against the snapshot, its content against its kind (an article
// image must be a raster image).
func receiveImportFile(fs *fileStore, src ImportSource, f importFile) (*importFileBytes, error) {
	open := src.OpenFile
	if f.Image {
		open = src.OpenImage
	}
	if open == nil {
		return nil, fmt.Errorf("kb: import: no source for %s", f.Source)
	}
	r, err := open(f.Source)
	if err != nil {
		return nil, stop("file %s cannot be read: %v", f.ID, err)
	}
	sp, err := fs.spool(r)
	_ = r.Close()
	if err != nil {
		return nil, fmt.Errorf("kb: import file %s: %w", f.ID, err)
	}
	fb := &importFileBytes{row: f, sp: sp}
	if sp.sha256 != f.SHA256 || sp.size != f.Size {
		sp.remove()
		return nil, stop("file %s differs from its SHA-256 or size in the snapshot", f.ID)
	}
	if f.Image {
		fb.mime, err = checkImage(sp.file, sp.size)
	} else {
		kind := kindOfName(f.Name)
		if kind == "" {
			err = fmt.Errorf("%w: %s", ErrUnsupportedType, f.Name)
		} else if err = checkContent(sp.file, sp.size, kind); err == nil {
			fb.mime = mimeOf[kind]
		}
	}
	if err != nil {
		sp.remove()
		return nil, stop("file %s fails the checks of a new file: %v", f.ID, err)
	}
	fb.pdfCheck = pdfCheckOf(fb.mime, sp)
	return fb, nil
}

func (s *Service) abortUploads(ctx context.Context, files []*importFileBytes) {
	if s.files == nil {
		return
	}
	for _, f := range files {
		if f.uploadID != "" {
			_ = s.files.objects.AbortMultipart(context.WithoutCancel(ctx), f.key, f.uploadID)
		}
	}
}

// importTargetTables lists the tables a fresh schema holds no row in, the import
// run included; an import goes only there.
var importTargetTables = []string{"documents", "collections", "files", "versions", "tags", "links", "pins", "reading_progress",
	"memory_undos", "memory_settings", "share_links", "article_images", "chat_sources", "import_runs"}

// importTarget refuses a schema that already holds anything: the import
// never writes over or next to what the chat holds.
func importTarget(ctx context.Context, tx pgx.Tx) error {
	for _, t := range importTargetTables {
		var held bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.`+pgx.Identifier{t}.Sanitize()+`)`).Scan(&held); err != nil {
			return fmt.Errorf("kb: import target: %w", err)
		}
		if held {
			return stop("schema kb already holds %s; import only into a clean schema (set the current one aside)", t)
		}
	}
	return nil
}

// writeImport writes every row of p but the files' (already pending), turns
// the files ready, queues their text, indexes every document and marks the
// run done, in the caller's transaction.
func (s *Service) writeImport(ctx context.Context, tx pgx.Tx, p *importPlan, snapshot string, pol ImportPolicy, record []byte) error {
	var state string
	if err := tx.QueryRow(ctx, `SELECT state FROM kb.import_runs WHERE id = 1 AND snapshot = $1 FOR UPDATE`, snapshot).Scan(&state); err != nil || state != "running" {
		return fmt.Errorf("%w: the import run is gone or no longer running", ErrClosed)
	}
	owners := map[int64]bool{}
	for _, d := range p.documents {
		owners[d.Owner] = true
	}
	for _, c := range p.collections {
		owners[c.Owner] = true
	}
	ids := make([]int64, 0, len(owners))
	for o := range owners {
		ids = append(ids, o)
	}
	slices.Sort(ids)
	for _, o := range ids {
		if err := activeUser(ctx, tx, s.tenantID, o, true); err != nil {
			return fmt.Errorf("kb: import: account %d: %w", o, err)
		}
	}
	exec := func(what, sql string, args ...any) error {
		if _, err := tx.Exec(ctx, sql, args...); err != nil {
			return fmt.Errorf("kb: import %s: %w", what, err)
		}
		return nil
	}
	nullable := func(s string) *string {
		if s == "" {
			return nil
		}
		return &s
	}

	// Collections: parents first.
	for _, top := range []bool{true, false} {
		var id, name, purpose, parent []*string
		var owner []int64
		var sortOrder []int32
		var created []time.Time
		for _, c := range p.collections {
			if (c.Parent == "") != top {
				continue
			}
			cid, cname := c.ID, c.Name
			id, name = append(id, &cid), append(name, &cname)
			purpose, parent = append(purpose, nullable(c.Purpose)), append(parent, nullable(c.Parent))
			owner, sortOrder, created = append(owner, c.Owner), append(sortOrder, int32(c.SortOrder)), append(created, c.CreatedAt)
		}
		if err := exec("collections", `
			INSERT INTO kb.collections (id, tenant_id, owner_id, parent_id, name, sort_order, purpose, created_at, updated_at)
			SELECT i::uuid, $1, o, p::uuid, n, s, pu, c, c
			FROM unnest($2::text[], $3::bigint[], $4::text[], $5::text[], $6::int[], $7::text[], $8::timestamptz[]) AS x (i, o, p, n, s, pu, c)`,
			s.tenantID, id, owner, parent, name, sortOrder, purpose, created); err != nil {
			return err
		}
	}

	{
		n := len(p.documents)
		id, scope, title, kind, lang := make([]string, n), make([]string, n), make([]string, n), make([]string, n), make([]string, n)
		collection, group := make([]*string, n), make([]*string, n)
		owner := make([]int64, n)
		public, indexable := make([]bool, n), make([]bool, n)
		sortOrder := make([]int32, n)
		created, updated := make([]time.Time, n), make([]time.Time, n)
		deleted := make([]*time.Time, n)
		for i, d := range p.documents {
			id[i], scope[i], title[i], kind[i], lang[i] = d.ID, d.Scope, d.Title, d.Kind, d.Lang
			collection[i], group[i] = nullable(d.Collection), nullable(d.TranslationGroup)
			owner[i], public[i], indexable[i], sortOrder[i] = d.Owner, d.Public, d.Indexable, int32(d.SortOrder)
			created[i], updated[i], deleted[i] = d.CreatedAt, d.UpdatedAt, d.DeletedAt
		}
		if err := exec("documents", `
			INSERT INTO kb.documents (id, tenant_id, owner_id, scope, collection_id, title, kind, lang, translation_group_id,
				is_public, indexable, sort_order, created_at, updated_at, deleted_at)
			SELECT i::uuid, $1, o, sc, c::uuid, t, k, l, g::uuid, pu, ix, so, cr, up, de
			FROM unnest($2::text[], $3::bigint[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[],
				$10::bool[], $11::bool[], $12::int[], $13::timestamptz[], $14::timestamptz[], $15::timestamptz[])
				AS x (i, o, sc, c, t, k, l, g, pu, ix, so, cr, up, de)`,
			s.tenantID, id, owner, scope, collection, title, kind, lang, group, public, indexable, sortOrder, created, updated, deleted); err != nil {
			return err
		}
	}

	// The files turn ready and join their documents.
	for _, f := range p.files {
		tag, err := tx.Exec(ctx, `UPDATE kb.files SET state = 'ready', upload_id = NULL, document_id = $2 WHERE id = $1 AND state = 'pending'`,
			f.ID, nullable(f.Document))
		if err != nil {
			return fmt.Errorf("kb: import file %s: %w", f.ID, err)
		}
		if tag.RowsAffected() != 1 {
			return fmt.Errorf("kb: import file %s: the pending file was removed while it was written", f.ID)
		}
	}

	{
		n := len(p.versions)
		id, doc, title, via, hash := make([]string, n), make([]string, n), make([]string, n), make([]string, n), make([]string, n)
		markdown, file, summary := make([]*string, n), make([]*string, n), make([]*string, n)
		version, restored := make([]int32, n), make([]*int32, n)
		author := make([]int64, n)
		ai := make([]bool, n)
		created := make([]time.Time, n)
		for i, v := range p.versions {
			id[i], doc[i], title[i], via[i], hash[i] = v.ID, v.Document, v.Title, v.Via, v.ContentHash
			markdown[i], file[i], summary[i] = v.Markdown, nullable(v.FileID), v.Summary
			version[i], author[i], ai[i], created[i] = int32(v.Version), v.Author, v.AIMade, v.CreatedAt
			if v.RestoredFrom != nil {
				r := int32(*v.RestoredFrom)
				restored[i] = &r
			}
		}
		if err := exec("versions", `
			INSERT INTO kb.versions (id, document_id, version, title, markdown, file_id, author_id, via, ai_made, summary, restored_from, content_hash, created_at)
			SELECT i::uuid, d::uuid, v, t, m, f::uuid, a, vi, ai, s, r, h, c
			FROM unnest($1::text[], $2::text[], $3::int[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::text[], $9::bool[],
				$10::text[], $11::int[], $12::text[], $13::timestamptz[]) AS x (i, d, v, t, m, f, a, vi, ai, s, r, h, c)`,
			id, doc, version, title, markdown, file, author, via, ai, summary, restored, hash, created); err != nil {
			return err
		}
	}

	{
		doc, tag := make([]string, len(p.tags)), make([]string, len(p.tags))
		for i, t := range p.tags {
			doc[i], tag[i] = t.Document, t.Tag
		}
		if err := exec("tags", `INSERT INTO kb.tags (document_id, tag) SELECT d::uuid, t FROM unnest($1::text[], $2::text[]) AS x (d, t)`, doc, tag); err != nil {
			return err
		}
	}

	{
		n := len(p.links)
		id, src, dst, title, kind := make([]string, n), make([]string, n), make([]string, n), make([]string, n), make([]string, n)
		label := make([]*string, n)
		created := make([]time.Time, n)
		for i, l := range p.links {
			id[i], src[i], dst[i], title[i], kind[i], label[i], created[i] = l.ID, l.Source, l.Target, l.TargetTitle, l.Kind, l.Label, l.CreatedAt
		}
		if err := exec("links", `
			INSERT INTO kb.links (id, source_id, target_id, target_title, kind, label, created_at)
			SELECT i::uuid, s::uuid, t::uuid, tt, k, l, c
			FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[]) AS x (i, s, t, tt, k, l, c)`,
			id, src, dst, title, kind, label, created); err != nil {
			return err
		}
	}

	{
		user, doc, created := make([]int64, len(p.pins)), make([]string, len(p.pins)), make([]time.Time, len(p.pins))
		for i, r := range p.pins {
			user[i], doc[i], created[i] = r.User, r.Document, r.CreatedAt
		}
		if err := exec("pins", `INSERT INTO kb.pins (user_id, document_id, sort_order, created_at)
			SELECT u, d::uuid, 0, c FROM unnest($1::bigint[], $2::text[], $3::timestamptz[]) AS x (u, d, c)`, user, doc, created); err != nil {
			return err
		}
	}

	{
		n := len(p.reading)
		user, doc, progress, anchor, updated := make([]int64, n), make([]string, n), make([]int16, n), make([]*string, n), make([]time.Time, n)
		for i, r := range p.reading {
			user[i], doc[i], progress[i], anchor[i], updated[i] = r.User, r.Document, int16(r.Progress), r.Anchor, r.UpdatedAt
		}
		if err := exec("reading progress", `INSERT INTO kb.reading_progress (user_id, document_id, progress, anchor, updated_at)
			SELECT u, d::uuid, p, a, c FROM unnest($1::bigint[], $2::text[], $3::smallint[], $4::text[], $5::timestamptz[]) AS x (u, d, p, a, c)`,
			user, doc, progress, anchor, updated); err != nil {
			return err
		}
	}

	for _, m := range p.memoryUndos {
		if err := exec("memory undo", `INSERT INTO kb.memory_undos (token_hash, user_id, document_id, action, previous_version, written_version, line, expires_at, used_at, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
			m.TokenHash, m.User, m.Document, m.Action, m.PreviousVersion, m.WrittenVersion, m.Line, m.ExpiresAt, m.UsedAt, m.CreatedAt); err != nil {
			return err
		}
	}
	for _, m := range p.memorySettings {
		if err := exec("memory settings", `INSERT INTO kb.memory_settings (user_id, paused, sensitive, updated_at) VALUES ($1, $2, $3, $4)`,
			m.User, m.Paused, m.Sensitive, pol.At); err != nil {
			return err
		}
	}

	for _, l := range p.shareLinks {
		revoked := l.RevokedAt
		if l.RevokedByImport {
			at := pol.At
			revoked = &at
		}
		if err := exec("share link", `INSERT INTO kb.share_links (id, document_id, token_hash, last4, created_by, expires_at, revoked_at, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
			l.ID, l.Document, l.TokenHash, l.Last4, l.CreatedBy, l.ExpiresAt, revoked, l.CreatedAt); err != nil {
			return err
		}
	}

	for _, a := range p.articleImages {
		if err := exec("article image", `INSERT INTO kb.article_images (document_id, legacy_path, file_id, created_at) VALUES ($1, $2, $3, $4)`,
			a.Document, a.Path, a.FileID, pol.At); err != nil {
			return err
		}
	}

	// The text of every document file is extracted again by the queue (no
	// AI is called); the search index is written now.
	for _, f := range p.files {
		if f.Image || f.Document == "" {
			continue
		}
		if err := s.queueExtraction(ctx, tx, FileInfo{ID: f.ID}); err != nil {
			return err
		}
	}
	for _, d := range p.documents {
		if err := s.reindex(ctx, tx, d.ID); err != nil {
			return err
		}
	}
	return exec("run", `UPDATE kb.import_runs SET state = 'done', finished_at = $2, report = $3 WHERE id = 1 AND snapshot = $1`,
		snapshot, s.now(), record)
}

// discardImport undoes an import cut short: its pending files go (their
// objects queued for deletion) with the run, so the schema is clean again.
// A run that finished is never discarded here.
func (s *Service) discardImport(ctx context.Context, snapshot string) error {
	return s.write(context.WithoutCancel(ctx), OpImport, func(tx pgx.Tx) error {
		var state string
		err := tx.QueryRow(ctx, `SELECT state FROM kb.import_runs WHERE id = 1 FOR UPDATE`).Scan(&state)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("kb: import run: %w", err)
		}
		if state != "running" {
			return fmt.Errorf("kb: the import run is %s; it is not discarded", state)
		}
		if _, err := trashFiles(ctx, tx, `state = 'pending'`, s.tenantID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM kb.import_runs WHERE id = 1 AND snapshot = $1 AND state = 'running'`, snapshot); err != nil {
			return fmt.Errorf("kb: import run: %w", err)
		}
		return nil
	})
}

// voidImport marks the import of this schema void, on the session of a
// change of the switch to legacy (under its exclusive lock, before the file
// changes): back in legacy the import is never served or continued. A
// schema without the table (its migration not run yet) has no import.
func voidImport(ctx context.Context, conn *pgx.Conn, at time.Time) error {
	var exists bool
	if err := conn.QueryRow(ctx, `SELECT to_regclass('kb.import_runs') IS NOT NULL`).Scan(&exists); err != nil {
		return fmt.Errorf("kb: void import: %w", err)
	}
	if !exists {
		return nil
	}
	if _, err := conn.Exec(ctx, `UPDATE kb.import_runs SET state = 'void', voided_at = $1 WHERE state <> 'void'`, at); err != nil {
		return fmt.Errorf("kb: void import: %w", err)
	}
	return nil
}

// importReady refuses the move from frozen to chat-read while the schema
// holds an import that is not done and verified (running, void, or never
// checked by VerifyImport). A schema without an import may move on.
func importReady(ctx context.Context, conn *pgx.Conn) error {
	var exists bool
	if err := conn.QueryRow(ctx, `SELECT to_regclass('kb.import_runs') IS NOT NULL`).Scan(&exists); err != nil {
		return fmt.Errorf("kb: import run: %w", err)
	}
	if !exists {
		return nil
	}
	var state string
	var verified bool
	err := conn.QueryRow(ctx, `SELECT state, verified_at IS NOT NULL FROM kb.import_runs WHERE id = 1`).Scan(&state, &verified)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("kb: import run: %w", err)
	}
	if state != "done" || !verified {
		return fmt.Errorf("kb: the import is %s and verified %t: chat-read serves only a verified import (set a void one aside and import again)", state, verified)
	}
	return nil
}

// SetAsideImport makes schema kb clean for a new import: the current schema
// (a void or broken import) is renamed kb_void_<unix seconds>, never dropped
// here, and a new empty one is migrated. It runs only in legacy or frozen,
// under the exclusive switch lock. The new schema carries over the privacy
// log mark: it is filled from a newer snapshot, and an older mark would keep
// it closed. It returns the name of the set-aside schema.
func SetAsideImport(ctx context.Context, connect Connect, statePath, databaseURL string, logger *slog.Logger, now time.Time) (string, error) {
	conn, err := connect(ctx)
	if err != nil {
		return "", fmt.Errorf("kb: set aside: connect: %w", err)
	}
	defer func() { _ = conn.Close(context.WithoutCancel(ctx)) }()
	aside := voidName(now)
	var seq int64
	var hash []byte
	err = pgx.BeginFunc(ctx, conn, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SET LOCAL lock_timeout = '30s'`); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(`+switchLock+`)`); err != nil {
			return fmt.Errorf("kb: switch lock: %w", err)
		}
		sw, err := ReadSwitch(statePath)
		if err != nil {
			return err
		}
		if err := sw.sameAsAnchor(ctx, tx); err != nil {
			return err
		}
		if sw.State != StateLegacy && sw.State != StateFrozen {
			return fmt.Errorf("kb: set aside only in legacy or frozen, not %s", sw.State)
		}
		var state string
		err = tx.QueryRow(ctx, `SELECT state FROM kb.import_runs WHERE id = 1`).Scan(&state)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("kb: import run: %w", err)
		}
		if state == "done" && sw.State == StateFrozen {
			return errors.New("kb: the import is done and the switch is frozen: move back to legacy first, which makes it void")
		}
		if err := tx.QueryRow(ctx, `SELECT log_seq, log_hash FROM kb.log_mark WHERE id = 1`).Scan(&seq, &hash); err != nil {
			return fmt.Errorf("kb: read log mark: %w", err)
		}
		if _, err := tx.Exec(ctx, `ALTER SCHEMA kb RENAME TO `+pgx.Identifier{aside}.Sanitize()); err != nil {
			return fmt.Errorf("kb: set aside: %w", err)
		}
		if _, err := tx.Exec(ctx, `CREATE SCHEMA kb`); err != nil {
			return fmt.Errorf("kb: set aside: %w", err)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	if err := Migrate(ctx, databaseURL, logger); err != nil {
		return aside, fmt.Errorf("kb: the schema was set aside as %s but the new one did not migrate (run migrate): %w", aside, err)
	}
	if _, err := conn.Exec(ctx, `UPDATE kb.log_mark SET log_seq = $1, log_hash = $2 WHERE id = 1`, seq, hash); err != nil {
		return aside, fmt.Errorf("kb: carry the log mark over: %w", err)
	}
	return aside, nil
}
