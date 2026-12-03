package metrics

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"testing"

	"app.local/server/internal/media"
	"app.local/server/internal/metrics/sheet"
	"github.com/xuri/excelize/v2"
)

// Every number below is made up.

// fakeFiles is the file store: object key to bytes.
type fakeFiles map[string][]byte

func (f fakeFiles) ReadOriginal(_ context.Context, file *media.File) (io.ReadCloser, error) {
	data, ok := f[file.Key]
	if !ok {
		return nil, errors.New("no such object")
	}
	return io.NopCloser(bytes.NewReader(data)), nil
}

type fileFixture struct {
	*sourceFixture
	files fakeFiles
	n     int
}

func newFileFixture(t *testing.T) *fileFixture {
	f := &fileFixture{sourceFixture: newSourceFixture(t), files: fakeFiles{}}
	f.svc.SetFiles(f.files, tenant)
	return f
}

// upload stores a file of owner as MediaService would and returns its
// public id.
func (f *fileFixture) upload(owner int64, name string, data []byte) string {
	f.t.Helper()
	f.n++
	pub := fmt.Sprintf("file%018d", f.n)
	key := "doc/" + pub
	f.files[key] = data
	sum := sha256.Sum256(data)
	f.exec(`INSERT INTO files (public_id, tenant_id, owner_id, kind, mime_type, size, file_name, file_hash, source_hash, object_key)
		VALUES ($1, $2, $3, 'document', 'application/octet-stream', $4, $5, $6, $6, $7)`,
		pub, tenant, owner, len(data), name, hex.EncodeToString(sum[:]), key)
	return pub
}

func (f *fileFixture) version(owner, sourceID int64, name, body string) FileVersion {
	f.t.Helper()
	v, err := f.svc.AddFileVersion(f.ctx, owner, sourceID, f.upload(owner, name, []byte(body)))
	if err != nil {
		f.t.Fatal(err)
	}
	return v
}

func (f *fileFixture) versionStatus(sourceID, versionID int64) FileVersion {
	f.t.Helper()
	list, err := f.svc.ListFileVersions(f.ctx, f.a, sourceID)
	if err != nil {
		f.t.Fatal(err)
	}
	for _, v := range list {
		if v.ID == versionID {
			return v
		}
	}
	f.t.Fatalf("version %d not listed", versionID)
	return FileVersion{}
}

var dailyTable = sheet.Template{Tables: []sheet.Table{{Sheet: "CSV", HeaderRow: 1, DateHeader: "Ngày", Columns: []sheet.Column{
	{Key: "revenue", Header: "Doanh thu", Unit: "tr"}, {Key: "orders", Header: "Số đơn"},
}}}}

func TestFileSource(t *testing.T) {
	f := newFileFixture(t)
	board, err := f.svc.CreateBoard(f.ctx, f.a, "Sales", "")
	if err != nil {
		t.Fatal(err)
	}
	src, err := f.svc.CreateSource(f.ctx, f.a, NewSource{BoardID: board.ID, Name: "Daily file", Kind: "file", ReadOnNew: true, SilenceDays: 3}, "file-1")
	if err != nil {
		t.Fatal(err)
	}
	if !src.ReadOnNew || src.SilenceDays != 3 || src.Kind != "file" {
		t.Fatalf("source %+v", src)
	}
	v1 := f.version(f.a, src.ID, "ngay.csv", "Ngày;Doanh thu;Số đơn\n21/11/2026;\"1.204,5\";31\n22/11/2026;\"1.317,25\";28\n")
	// A template from the version: the preview reads it before it is saved.
	res, err := f.svc.PreviewSheet(f.ctx, f.a, src.ID, 0, dailyTable)
	if err != nil || res.Status != "read" || len(res.Values) != 4 {
		t.Fatalf("preview: %+v %v", res, err)
	}
	tpl, err := f.svc.CreateSheetTemplate(f.ctx, f.a, src.ID, dailyTable, "")
	if err != nil {
		t.Fatal(err)
	}
	if tpl.Kind != "sheet" || tpl.Sheet == nil || len(tpl.Template.Fields) != 2 || tpl.Template.Fields[0].Anchor != "Doanh thu" {
		t.Fatalf("template %+v", tpl)
	}
	revenue, err := f.svc.CreateMetric(f.ctx, f.a, board.ID, MetricInput{Name: "Revenue", Unit: "tr", Period: "day"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetBinding(f.ctx, f.a, revenue.ID, Binding{SourceID: src.ID, TemplateID: tpl.ID, FieldKey: "revenue"}); err != nil {
		t.Fatal(err)
	}
	f.pass()
	if got := f.value(revenue.ID, "2026-11-22"); got != "1317.25" {
		t.Fatalf("22/11: %s", got)
	}
	if got := f.value(revenue.ID, "2026-11-21"); got != "1204.5" {
		t.Fatalf("21/11: %s", got)
	}
	if v := f.versionStatus(src.ID, v1.ID); v.Status != "read" {
		t.Fatalf("v1 %+v", v)
	}

	// A new version with the columns moved and a figure fixed: read at once.
	v2 := f.version(f.a, src.ID, "ngay.csv", "Số đơn,Ghi chú,Ngày,Doanh thu\n31,x,21/11/2026,\"1.204,5\"\n28,y,22/11/2026,\"1.320,75\"\n")
	f.pass()
	if got := f.value(revenue.ID, "2026-11-22"); got != "1320.75" {
		t.Fatalf("moved columns: %s", got)
	}
	// «Xem gốc» of the value: the version and the cells read.
	var rawItem int64
	if err := f.st.Pool().QueryRow(f.ctx, `SELECT id FROM metrics.raw_items WHERE source_id = $1 AND file_version_id = $2`, src.ID, v2.ID).Scan(&rawItem); err != nil {
		t.Fatal(err)
	}
	view, err := f.svc.GetFileView(f.ctx, f.a, src.ID, 0, rawItem, "")
	if err != nil {
		t.Fatal(err)
	}
	if view.VersionID != v2.ID || view.Sheet != "CSV" || len(view.Rows) != 3 || view.Rows[0][3] != "Doanh thu" {
		t.Fatalf("view %+v", view)
	}
	for _, cell := range []string{"D3", "C3", "D2"} {
		if !slices.Contains(view.Highlight, cell) {
			t.Fatalf("highlight %v lacks %s", view.Highlight, cell)
		}
	}

	// A column gone: unmatched, named, nothing read.
	v3 := f.version(f.a, src.ID, "ngay.csv", "Ngày;Doanh thu\n23/11/2026;\"1.111,5\"\n")
	f.pass()
	if v := f.versionStatus(src.ID, v3.ID); v.Status != "unmatched" || !slices.Equal(v.Missing, []string{"Số đơn"}) {
		t.Fatalf("v3 %+v", v)
	}
	if got := f.value(revenue.ID, "2026-11-23"); !strings.HasPrefix(got, "none") {
		t.Fatalf("unmatched version wrote %s", got)
	}

	// The newest MaxFileVersions versions are kept.
	for i := range MaxFileVersions {
		f.version(f.a, src.ID, "ngay.csv", fmt.Sprintf("Ngày;Doanh thu;Số đơn\n%02d/10/2026;%d;%d\n", i+1, 400+i, i+2))
	}
	if n := f.count(`SELECT count(*) FROM metrics.file_versions WHERE source_id = $1`, src.ID); n != MaxFileVersions {
		t.Fatalf("%d versions kept", n)
	}
	// The oldest went first.
	if n := f.count(`SELECT count(*) FROM metrics.file_versions WHERE id IN ($1, $2, $3)`, v1.ID, v2.ID, v3.ID); n != 0 {
		t.Fatalf("old versions kept: %d", n)
	}
}

func TestFileSourceRules(t *testing.T) {
	f := newFileFixture(t)
	board, err := f.svc.CreateBoard(f.ctx, f.a, "Sales", "")
	if err != nil {
		t.Fatal(err)
	}
	src, err := f.svc.CreateSource(f.ctx, f.a, NewSource{BoardID: board.ID, Name: "Monthly file", Kind: "file"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.CreateSheetTemplate(f.ctx, f.a, src.ID, sheet.Template{
		Cells: []sheet.CellField{{Key: "total", Sheet: "Tổng", Cell: "B4", Unit: "tr"}},
	}, ""); err != nil {
		t.Fatal(err)
	}

	// An .xlsx with a formula: its stored result is read, nothing runs.
	wb := excelize.NewFile()
	if err := wb.SetSheetName("Sheet1", "Tổng"); err != nil {
		t.Fatal(err)
	}
	for cell, v := range map[string]any{"A2": 812.5, "A3": 96.25, "B4": 908.75} {
		if err := wb.SetCellValue("Tổng", cell, v); err != nil {
			t.Fatal(err)
		}
	}
	if err := wb.SetCellFormula("Tổng", "B4", "A2+A3"); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := wb.Write(&buf); err != nil {
		t.Fatal(err)
	}
	v, err := f.svc.AddFileVersion(f.ctx, f.a, src.ID, f.upload(f.a, "thang.xlsx", buf.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	// Not read at once: the source waits for the owner.
	f.pass()
	if got := f.versionStatus(src.ID, v.ID); got.Status != "" {
		t.Fatalf("read without asking: %+v", got)
	}
	got, err := f.svc.ReadFileVersion(f.ctx, f.a, src.ID, v.ID)
	if err != nil || got.Status != "read" {
		t.Fatalf("read now: %+v %v", got, err)
	}
	var value string
	if err := f.st.Pool().QueryRow(f.ctx, `SELECT cells[1] FROM metrics.raw_items WHERE file_version_id = $1`, v.ID).Scan(&value); err != nil || value != "Tổng!B4" {
		t.Fatalf("cells %q %v", value, err)
	}

	// Refusals: a macro workbook, a file that is not a sheet, another
	// account's file, another account's source.
	for name, body := range map[string][]byte{"macro.xlsm": buf.Bytes(), "notes.txt": []byte("a;b\n1;2\n"), "fake.xlsx": []byte("not a zip")} {
		if _, err := f.svc.AddFileVersion(f.ctx, f.a, src.ID, f.upload(f.a, name, body)); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
	theirs := f.upload(f.b, "ngay.csv", []byte("a;b\n1;2\n"))
	if _, err := f.svc.AddFileVersion(f.ctx, f.a, src.ID, theirs); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another account's file: %v", err)
	}
	if _, err := f.svc.AddFileVersion(f.ctx, f.b, src.ID, theirs); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another account's source: %v", err)
	}
	if _, err := f.svc.GetFileView(f.ctx, f.b, src.ID, v.ID, 0, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another account's view: %v", err)
	}
	if _, err := f.svc.ListFileVersions(f.ctx, f.b, src.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another account's versions: %v", err)
	}
	// A sheet template on a source that is not a file source.
	manual, err := f.svc.CreateSource(f.ctx, f.a, NewSource{BoardID: board.ID, Name: "Typed", Kind: "manual"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.CreateSheetTemplate(f.ctx, f.a, manual.ID, dailyTable, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("sheet template on a manual source: %v", err)
	}
	if _, err := f.svc.CreateSource(f.ctx, f.a, NewSource{BoardID: board.ID, Name: "Quiet", Kind: "file", SilenceDays: MaxSilenceDays + 1}, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("silence days: %v", err)
	}
}
