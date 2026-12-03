package metrics

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"app.local/server/internal/media"
	"app.local/server/internal/metrics/sheet"
	"github.com/jackc/pgx/v5"
)

// The file source (ADR 0036, phase 5): Excel (.xlsx) or CSV files the
// owner uploads through Chat's file store, each upload a new version. The
// newest MaxFileVersions versions are kept; an older one's row goes and the
// media lifecycle collects its file. A version is read with the source's
// sheet templates (package metrics/sheet) as soon as it is uploaded when
// ReadOnNew is set, else when the owner asks (ReadFileVersion). A source
// whose versions stop coming raises the silence alert of phase 3.

// MaxFileVersions is how many versions of a file source are kept.
const MaxFileVersions = 10

// fileViewRows and fileViewCols bound the grid «Xem gốc» shows.
const (
	fileViewRows = 200
	fileViewCols = 40
)

// FileStore reads the bytes of a stored file (media.Service).
type FileStore interface {
	ReadOriginal(ctx context.Context, f *media.File) (io.ReadCloser, error)
}

// SetFiles connects Chat's file store (nil while it keeps no files): file
// sources need it. Call it before RunSources.
func (s *Service) SetFiles(files FileStore, tenantID string) {
	s.files, s.tenantID = files, tenantID
	s.adapters["file"] = fileAdapter{s: s}
}

// fileConfig is sources.config of a file source.
type fileConfig struct {
	ReadOnNew bool `json:"read_on_new"`
}

// NewSource is a file, webhook or manual source to add to a board.
type NewSource struct {
	BoardID int64
	Name    string
	// Kind: file, webhook or manual.
	Kind string
	// ReadOnNew: a file source reads each new version at once.
	ReadOnNew bool
	// SilenceDays: alert when the source is quiet longer (0: twice the
	// usual gap between items).
	SilenceDays int
}

// MaxSilenceDays bounds a source's own silence threshold.
const MaxSilenceDays = 365

// CreateSource adds a file, webhook or manual source to a board of the
// owner. A webhook source gets its URL (WebhookURL).
func (s *Service) CreateSource(ctx context.Context, owner int64, in NewSource, opID string) (Source, error) {
	if err := s.check(owner); err != nil {
		return Source{}, err
	}
	name, err := cleanName(in.Name)
	if err != nil {
		return Source{}, err
	}
	if in.SilenceDays < 0 || in.SilenceDays > MaxSilenceDays {
		return Source{}, invalid(fmt.Sprintf("the silence alert takes 0 to %d days", MaxSilenceDays))
	}
	var config []byte
	switch in.Kind {
	case "file":
		if s.files == nil {
			return Source{}, invalid("this server keeps no files")
		}
		config, err = json.Marshal(fileConfig{ReadOnNew: in.ReadOnNew})
	case "webhook":
		if s.hook == nil {
			return Source{}, invalid("webhooks are off on this server")
		}
		config = []byte("{}")
	case "manual":
		config = []byte("{}")
	default:
		return Source{}, invalid("unknown source kind")
	}
	if err != nil {
		return Source{}, fmt.Errorf("metrics: source config: %w", err)
	}
	req := struct {
		Board  int64  `json:"board"`
		Name   string `json:"name"`
		Kind   string `json:"kind"`
		Read   bool   `json:"read"`
		Silent int    `json:"silent"`
	}{in.BoardID, name, in.Kind, in.ReadOnNew, in.SilenceDays}
	var out Source
	err = s.inBoard(ctx, owner, in.BoardID, true, func(tx pgx.Tx) error {
		out, err = once(ctx, tx, owner, opID, "create_source", req, func() (Source, error) {
			var n int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM metrics.sources WHERE board_id = $1`, in.BoardID).Scan(&n); err != nil {
				return Source{}, fmt.Errorf("metrics: count sources: %w", err)
			}
			if n >= MaxSourcesPerBoard {
				return Source{}, ErrLimit
			}
			var silence *string
			if in.SilenceDays > 0 {
				v := strconv.Itoa(in.SilenceDays) + " days"
				silence = &v
			}
			var webhookID *string
			var sealed []byte
			if in.Kind == "webhook" {
				id, token, err := newWebhookCredentials()
				if err != nil {
					return Source{}, err
				}
				webhookID = &id
				sealed = s.hook.box.Seal([]byte(token), webhookAAD(id))
			}
			var id int64
			if err := tx.QueryRow(ctx, `
				INSERT INTO metrics.sources (board_id, kind, name, config, silence_after, webhook_id, secret_sealed)
				VALUES ($1, $2, $3, $4, $5::text::interval, $6, $7) RETURNING id`,
				in.BoardID, in.Kind, name, config, silence, webhookID, sealed).Scan(&id); err != nil {
				return Source{}, fmt.Errorf("metrics: create source: %w", err)
			}
			src, err := ownedSource(ctx, tx, owner, id, false)
			return src.Source, err
		})
		return err
	})
	return out, err
}

// FileVersion is an uploaded version of a file source.
type FileVersion struct {
	ID         int64
	FileName   string
	Size       int64
	UploadedAt time.Time
	// Status of its reading ("" before it is read).
	Status  string
	Missing []string
}

// fileSource loads a file source of the owner inside q.
func fileSource(ctx context.Context, q querier, owner, sourceID int64, lock bool) (sourceRow, error) {
	src, err := ownedSource(ctx, q, owner, sourceID, lock)
	if err != nil {
		return sourceRow{}, err
	}
	if src.Kind != "file" {
		return sourceRow{}, invalid("not a file source")
	}
	return src, nil
}

// readUpload reads the bytes of a stored file, at most the file limit.
func (s *Service) readUpload(ctx context.Context, f *media.File) ([]byte, error) {
	if s.files == nil {
		return nil, invalid("this server keeps no files")
	}
	if f.Size > sheet.MaxFileBytes {
		return nil, invalid(fmt.Sprintf("the file is larger than %d MB", sheet.MaxFileBytes>>20))
	}
	body, err := s.files.ReadOriginal(ctx, f)
	if err != nil {
		return nil, fmt.Errorf("metrics: read file: %w", err)
	}
	defer func() { _ = body.Close() }()
	data, err := io.ReadAll(io.LimitReader(body, sheet.MaxFileBytes+1))
	if err != nil {
		return nil, fmt.Errorf("metrics: read file: %w", err)
	}
	if len(data) > sheet.MaxFileBytes {
		return nil, invalid(fmt.Sprintf("the file is larger than %d MB", sheet.MaxFileBytes>>20))
	}
	return data, nil
}

func sheetError(err error) error {
	switch {
	case errors.Is(err, sheet.ErrUnsupported):
		return invalid("only .xlsx and .csv files are read")
	case errors.Is(err, sheet.ErrTooLarge):
		return invalid(fmt.Sprintf("the file is larger than %d MB", sheet.MaxFileBytes>>20))
	case errors.Is(err, sheet.ErrUnreadable):
		return invalid("the file cannot be read")
	default:
		return err
	}
}

// AddFileVersion makes an uploaded file (its file_id, an upload of the
// owner) a new version of a file source of the owner; versions past
// MaxFileVersions go.
func (s *Service) AddFileVersion(ctx context.Context, owner, sourceID int64, fileID string) (FileVersion, error) {
	if err := s.check(owner); err != nil {
		return FileVersion{}, err
	}
	if s.files == nil {
		return FileVersion{}, invalid("this server keeps no files")
	}
	files, err := media.LoadFiles(ctx, s.pool, s.tenantID, []string{fileID})
	if err != nil {
		return FileVersion{}, err
	}
	f, ok := files[fileID]
	if !ok || f.OwnerID != owner {
		return FileVersion{}, ErrNotFound
	}
	data, err := s.readUpload(ctx, f)
	if err != nil {
		return FileVersion{}, err
	}
	if _, err := sheet.Read(f.Name, data); err != nil {
		return FileVersion{}, sheetError(err)
	}
	var out FileVersion
	var readNow bool
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		src, err := fileSource(ctx, tx, owner, sourceID, true)
		if err != nil {
			return err
		}
		readNow = src.ReadOnNew
		out = FileVersion{FileName: f.Name, Size: f.Size}
		if err := tx.QueryRow(ctx, `
			INSERT INTO metrics.file_versions (source_id, file_id, file_name, sha256, size) VALUES ($1, $2, $3, $4, $5)
			RETURNING id, uploaded_at`, sourceID, f.ID, f.Name, f.Hash, f.Size).Scan(&out.ID, &out.UploadedAt); err != nil {
			return fmt.Errorf("metrics: add version: %w", err)
		}
		if _, err := tx.Exec(ctx, `
			DELETE FROM metrics.file_versions WHERE source_id = $1 AND id NOT IN (
				SELECT id FROM metrics.file_versions WHERE source_id = $1 ORDER BY id DESC LIMIT $2)`, sourceID, MaxFileVersions); err != nil {
			return fmt.Errorf("metrics: drop old versions: %w", err)
		}
		return nil
	})
	if err != nil {
		return FileVersion{}, err
	}
	if readNow {
		s.Kick()
	}
	return out, nil
}

// ListFileVersions returns the kept versions of a file source of the
// owner, the newest first, with how each was read.
func (s *Service) ListFileVersions(ctx context.Context, owner, sourceID int64) ([]FileVersion, error) {
	var out []FileVersion
	err := s.inSource(ctx, owner, sourceID, false, func(tx pgx.Tx, src sourceRow) error {
		if src.Kind != "file" {
			return invalid("not a file source")
		}
		rows, err := tx.Query(ctx, `
			SELECT v.id, v.file_name, v.size, v.uploaded_at, coalesce(r.status, ''), coalesce(r.missing_anchors, '{}')
			FROM metrics.file_versions v
			LEFT JOIN metrics.raw_items r ON r.source_id = v.source_id AND r.external_ref = 'file:' || v.id
			WHERE v.source_id = $1 ORDER BY v.id DESC`, sourceID)
		if err != nil {
			return fmt.Errorf("metrics: list versions: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (FileVersion, error) {
			var v FileVersion
			err := r.Scan(&v.ID, &v.FileName, &v.Size, &v.UploadedAt, &v.Status, &v.Missing)
			return v, err
		})
		if err != nil {
			return fmt.Errorf("metrics: list versions: %w", err)
		}
		return nil
	})
	return out, err
}

// loadVersion reads a version of a file source into a workbook.
func (s *Service) loadVersion(ctx context.Context, q querier, sourceID, versionID int64) (Item, error) {
	var fileID int64
	var at time.Time
	var hash string
	err := q.QueryRow(ctx, `SELECT file_id, uploaded_at, sha256 FROM metrics.file_versions WHERE id = $1 AND source_id = $2`,
		versionID, sourceID).Scan(&fileID, &at, &hash)
	if errors.Is(err, pgx.ErrNoRows) {
		return Item{}, ErrNotFound
	}
	if err != nil {
		return Item{}, fmt.Errorf("metrics: load version: %w", err)
	}
	rows, err := q.Query(ctx, `SELECT `+media.FileColumns+` FROM files f WHERE f.id = $1`, fileID)
	if err != nil {
		return Item{}, fmt.Errorf("metrics: load file: %w", err)
	}
	f, err := pgx.CollectExactlyOneRow(rows, func(r pgx.CollectableRow) (*media.File, error) { return media.ScanFile(r) })
	if err != nil {
		return Item{}, fmt.Errorf("metrics: load file: %w", err)
	}
	data, err := s.readUpload(ctx, f)
	if err != nil {
		return Item{}, err
	}
	wb, err := sheet.Read(f.Name, data)
	if err != nil {
		return Item{}, sheetError(err)
	}
	digest, err := hex.DecodeString(hash)
	if err != nil {
		digest = nil
	}
	return Item{Ref: "file:" + strconv.FormatInt(versionID, 10), At: at, Sheet: &wb, FileVersionID: versionID, Digest: digest}, nil
}

// fileAdapter reads the versions of a file source: Fetch the versions
// after the cursor (the last version read) when the source reads new
// versions at once, Lookup the versions named.
type fileAdapter struct{ s *Service }

func (fileAdapter) Kind() string { return "file" }

func (a fileAdapter) Fetch(ctx context.Context, q querier, src SourceRef, since int64, limit int) (Batch, error) {
	var cfg fileConfig
	if err := json.Unmarshal(src.Config, &cfg); err != nil {
		return Batch{}, fmt.Errorf("metrics: file source config: %w", err)
	}
	if !cfg.ReadOnNew {
		return Batch{Next: since}, nil
	}
	rows, err := q.Query(ctx, `SELECT id FROM metrics.file_versions WHERE source_id = $1 AND id > $2 ORDER BY id LIMIT $3`,
		src.ID, since, min(limit, 5))
	if err != nil {
		return Batch{}, fmt.Errorf("metrics: new versions: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return Batch{}, fmt.Errorf("metrics: new versions: %w", err)
	}
	b := Batch{Next: since, More: len(ids) == min(limit, 5)}
	for _, id := range ids {
		b.Next = id
		it, err := a.s.loadVersion(ctx, q, src.ID, id)
		if err != nil {
			// A version that cannot be read leaves an unmatched item, not a
			// stuck source.
			b.Items = append(b.Items, Item{Ref: "file:" + strconv.FormatInt(id, 10), At: time.Now(), FileVersionID: id, Sheet: &sheet.Workbook{}})
			continue
		}
		b.Items = append(b.Items, it)
	}
	return b, nil
}

func (a fileAdapter) Lookup(ctx context.Context, q querier, src SourceRef, refs []string) ([]Item, error) {
	var out []Item
	for _, ref := range refs {
		rest, ok := strings.CutPrefix(ref, "file:")
		if !ok {
			continue
		}
		id, err := strconv.ParseInt(rest, 10, 64)
		if err != nil {
			continue
		}
		it, err := a.s.loadVersion(ctx, q, src.ID, id)
		if errors.Is(err, ErrNotFound) {
			continue // the version is gone
		}
		if err != nil {
			return nil, err
		}
		out = append(out, it)
	}
	return out, nil
}

// pushAdapter serves sources whose items are pushed to the server (webhook,
// manual): nothing to fetch, and a pushed item is never read again (its
// content is not kept).
type pushAdapter struct{ kind string }

func (a pushAdapter) Kind() string { return a.kind }

func (pushAdapter) Fetch(_ context.Context, _ querier, _ SourceRef, since int64, _ int) (Batch, error) {
	return Batch{Next: since}, nil
}

func (pushAdapter) Lookup(context.Context, querier, SourceRef, []string) ([]Item, error) {
	return nil, nil
}

// ReadFileVersion reads a version of a file source of the owner now (also
// one already read: again), with the source's sheet templates.
func (s *Service) ReadFileVersion(ctx context.Context, owner, sourceID, versionID int64) (FileVersion, error) {
	if err := s.check(owner); err != nil {
		return FileVersion{}, err
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		src, err := fileSource(ctx, tx, owner, sourceID, false)
		if err != nil {
			return err
		}
		it, err := s.loadVersion(ctx, tx, sourceID, versionID)
		if err != nil {
			return err
		}
		st, err := loadSourceState(ctx, tx, src.ref())
		if err != nil {
			return err
		}
		if err := st.ingest(ctx, tx, it, true); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE metrics.sources SET read_seq = greatest(read_seq, $2) WHERE id = $1`, sourceID, versionID)
		return err
	})
	if err != nil {
		return FileVersion{}, err
	}
	list, err := s.ListFileVersions(ctx, owner, sourceID)
	if err != nil {
		return FileVersion{}, err
	}
	for _, v := range list {
		if v.ID == versionID {
			return v, nil
		}
	}
	return FileVersion{}, ErrNotFound
}

// CreateSheetTemplate adds a sheet template to a file source of the owner;
// the source then reads its kept versions again.
func (s *Service) CreateSheetTemplate(ctx context.Context, owner, sourceID int64, tpl sheet.Template, opID string) (TemplateInfo, error) {
	if err := tpl.Valid(); err != nil {
		return TemplateInfo{}, fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	return s.storeTemplate(ctx, owner, sourceID, "sheet", tpl, opID, func(src sourceRow) error {
		if src.Kind != "file" {
			return invalid("sheet templates are for file sources")
		}
		return nil
	})
}

// storeTemplate stores a template of kind (its spec, JSON) after allow
// accepted the source, and asks the source to read again.
func (s *Service) storeTemplate(ctx context.Context, owner, sourceID int64, kind string, spec any, opID string, allow func(sourceRow) error) (TemplateInfo, error) {
	if err := s.check(owner); err != nil {
		return TemplateInfo{}, err
	}
	body, err := json.Marshal(spec)
	if err != nil {
		return TemplateInfo{}, fmt.Errorf("metrics: template spec: %w", err)
	}
	req := struct {
		Source int64           `json:"source"`
		Kind   string          `json:"kind"`
		Spec   json.RawMessage `json:"spec"`
	}{sourceID, kind, body}
	var out TemplateInfo
	err = s.inSource(ctx, owner, sourceID, true, func(tx pgx.Tx, src sourceRow) error {
		if err := allow(src); err != nil {
			return err
		}
		out, err = once(ctx, tx, owner, opID, "create_template", req, func() (TemplateInfo, error) {
			var n int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM metrics.templates WHERE source_id = $1`, sourceID).Scan(&n); err != nil {
				return TemplateInfo{}, fmt.Errorf("metrics: count templates: %w", err)
			}
			if n >= MaxTemplatesPerSource {
				return TemplateInfo{}, ErrLimit
			}
			rows, err := tx.Query(ctx, `
				INSERT INTO metrics.templates (source_id, kind, spec) VALUES ($1, $2, $3)
				RETURNING id, source_id, kind, version, spec, created_at`, sourceID, kind, body)
			if err != nil {
				return TemplateInfo{}, fmt.Errorf("metrics: create template: %w", err)
			}
			t, err := pgx.CollectExactlyOneRow(rows, scanTemplate)
			if err != nil {
				return TemplateInfo{}, fmt.Errorf("metrics: create template: %w", err)
			}
			if _, err := tx.Exec(ctx, `UPDATE metrics.sources SET reread = true WHERE id = $1 AND kind IN ('chat', 'file')`, sourceID); err != nil {
				return TemplateInfo{}, fmt.Errorf("metrics: ask to read again: %w", err)
			}
			return t, nil
		})
		return err
	})
	if err != nil {
		return TemplateInfo{}, err
	}
	s.Kick()
	return out, nil
}

// latestVersion is the newest kept version of a file source (0: none).
func latestVersion(ctx context.Context, q querier, sourceID int64) (int64, error) {
	var id int64
	if err := q.QueryRow(ctx, `SELECT coalesce(max(id), 0) FROM metrics.file_versions WHERE source_id = $1`, sourceID).Scan(&id); err != nil {
		return 0, fmt.Errorf("metrics: latest version: %w", err)
	}
	return id, nil
}

// PreviewSheet reads a version of a file source (0: the newest) with a
// sheet template not saved yet; nothing is written.
func (s *Service) PreviewSheet(ctx context.Context, owner, sourceID, versionID int64, tpl sheet.Template) (sheet.Result, error) {
	if err := tpl.Valid(); err != nil {
		return sheet.Result{}, fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	var out sheet.Result
	err := s.inSource(ctx, owner, sourceID, false, func(tx pgx.Tx, src sourceRow) error {
		if src.Kind != "file" {
			return invalid("not a file source")
		}
		if versionID == 0 {
			v, err := latestVersion(ctx, tx, sourceID)
			if err != nil {
				return err
			}
			versionID = v
		}
		it, err := s.loadVersion(ctx, tx, sourceID, versionID)
		if err != nil {
			return err
		}
		out = tpl.Read(*it.Sheet, it.At.In(saigon))
		return nil
	})
	return out, err
}

// FileView is a sheet of a version as «Xem gốc» shows it.
type FileView struct {
	VersionID  int64
	FileName   string
	UploadedAt time.Time
	Sheets     []string
	Sheet      string
	// Rows of cell texts, at most fileViewRows × fileViewCols.
	Rows [][]string
	// Highlight are the cells of this sheet read into values (A1).
	Highlight []string
}

// GetFileView shows a sheet (the first, or the one holding the cells
// read) of a version of a file source of the owner: the version a raw
// item was read from (rawItemID), else versionID, else the newest.
func (s *Service) GetFileView(ctx context.Context, owner, sourceID, versionID, rawItemID int64, sheetName string) (FileView, error) {
	var out FileView
	err := s.inSource(ctx, owner, sourceID, false, func(tx pgx.Tx, src sourceRow) error {
		if src.Kind != "file" {
			return invalid("not a file source")
		}
		var cells []string
		if rawItemID != 0 {
			var v *int64
			err := tx.QueryRow(ctx, `SELECT file_version_id, cells FROM metrics.raw_items WHERE id = $1 AND source_id = $2`,
				rawItemID, sourceID).Scan(&v, &cells)
			if errors.Is(err, pgx.ErrNoRows) || err == nil && v == nil {
				return ErrNotFound
			}
			if err != nil {
				return fmt.Errorf("metrics: load item: %w", err)
			}
			versionID = *v
		}
		if versionID == 0 {
			v, err := latestVersion(ctx, tx, sourceID)
			if err != nil {
				return err
			}
			if v == 0 {
				return ErrNotFound
			}
			versionID = v
		}
		if err := tx.QueryRow(ctx, `SELECT file_name, uploaded_at FROM metrics.file_versions WHERE id = $1 AND source_id = $2`,
			versionID, sourceID).Scan(&out.FileName, &out.UploadedAt); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return fmt.Errorf("metrics: load version: %w", err)
		}
		it, err := s.loadVersion(ctx, tx, sourceID, versionID)
		if err != nil {
			return err
		}
		out.VersionID = versionID
		wb := it.Sheet
		for _, sh := range wb.Sheets {
			out.Sheets = append(out.Sheets, sh.Name)
		}
		if sheetName == "" && len(cells) > 0 {
			sheetName, _, _ = strings.Cut(cells[0], "!")
		}
		sh := wb.Find(sheetName)
		if sh == nil && len(wb.Sheets) > 0 {
			sh = &wb.Sheets[0]
		}
		if sh == nil {
			return nil
		}
		out.Sheet = sh.Name
		for r := 0; r < len(sh.Rows) && r < fileViewRows; r++ {
			row := make([]string, 0, min(len(sh.Rows[r]), fileViewCols))
			for c := 0; c < len(sh.Rows[r]) && c < fileViewCols; c++ {
				row = append(row, sh.Rows[r][c].Text)
			}
			out.Rows = append(out.Rows, row)
		}
		for _, c := range cells {
			if name, at, ok := strings.Cut(c, "!"); ok && strings.EqualFold(name, sh.Name) {
				out.Highlight = append(out.Highlight, at)
			}
		}
		return nil
	})
	return out, err
}
