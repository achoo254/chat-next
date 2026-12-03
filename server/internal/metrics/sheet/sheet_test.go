package sheet

import (
	"bytes"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
)

// Every number below is made up.

var ref = time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC)

// workbook builds an .xlsx in memory: one sheet "Bán hàng" with a header row
// in row 2 (a title above it) and a formula cell whose stored result is set.
func workbook(t *testing.T, headers []string, rows [][]any) []byte {
	t.Helper()
	f := excelize.NewFile()
	defer func() { _ = f.Close() }()
	const name = "Bán hàng"
	if err := f.SetSheetName("Sheet1", name); err != nil {
		t.Fatal(err)
	}
	if err := f.SetCellValue(name, "A1", "Báo cáo theo ngày"); err != nil {
		t.Fatal(err)
	}
	for c, h := range headers {
		cell, _ := excelize.CoordinatesToCellName(c+1, 2)
		if err := f.SetCellValue(name, cell, h); err != nil {
			t.Fatal(err)
		}
	}
	for r, row := range rows {
		for c, v := range row {
			cell, _ := excelize.CoordinatesToCellName(c+1, r+3)
			if err := f.SetCellValue(name, cell, v); err != nil {
				t.Fatal(err)
			}
		}
	}
	// A total computed by a formula; the file keeps its last result.
	if err := f.SetCellValue(name, "F10", 7315.25); err != nil {
		t.Fatal(err)
	}
	if err := f.SetCellFormula(name, "F10", "SUM(B3:B5)"); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := f.Write(&buf); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

var table = Template{
	Cells: []CellField{{Key: "total", Sheet: "Bán hàng", Cell: "F10", Unit: "tr"}},
	Tables: []Table{{Sheet: "bán hàng", HeaderRow: 2, DateHeader: "Ngày", Columns: []Column{
		{Key: "orders", Header: "Số đơn"}, {Key: "revenue", Header: "Doanh thu (tr)", Unit: "tr"},
	}}},
}

func values(r Result) map[string][]string {
	out := map[string][]string{}
	for _, v := range r.Values {
		p := ""
		if v.Period != nil {
			p = time.Date(v.Period.Year, time.Month(v.Period.Month), v.Period.Day, 0, 0, 0, 0, time.UTC).Format("01-02")
		}
		out[v.Key] = append(out[v.Key], v.Value+" "+v.Unit+"@"+p)
	}
	return out
}

func TestXLSXTableAndFormula(t *testing.T) {
	data := workbook(t, []string{"Ngày", "Doanh thu (tr)", "Số đơn"}, [][]any{
		{"21/11/2026", 1204.5, 31},
		{"22/11/2026", "1.317,25", 28},
		{"23/11/2026", "", 12},
	})
	wb, err := Read("bao-cao.xlsx", data)
	if err != nil {
		t.Fatal(err)
	}
	if err := table.Valid(); err != nil {
		t.Fatal(err)
	}
	res := table.Read(wb, ref)
	if res.Status != "read" || len(res.Missing) != 0 {
		t.Fatalf("read: %+v", res)
	}
	got := values(res)
	if !slices.Equal(got["total"], []string{"7315.25 tr@"}) {
		t.Fatalf("formula cell: %v", got["total"])
	}
	if !slices.Equal(got["revenue"], []string{"1317.25 tr@11-22", "1204.5 tr@11-21"}) {
		t.Fatalf("revenue: %v", got["revenue"])
	}
	if !slices.Equal(got["orders"], []string{"12 @11-23", "28 @11-22", "31 @11-21"}) {
		t.Fatalf("orders: %v", got["orders"])
	}
	if !slices.Contains(res.Cells, "Bán hàng!B4") || !slices.Contains(res.Cells, "Bán hàng!F10") {
		t.Fatalf("cells: %v", res.Cells)
	}

	// The same columns in another order read the same.
	moved := workbook(t, []string{"Số đơn", "Ngày", "Ghi chú", "Doanh thu (tr)"}, [][]any{
		{31, "21/11/2026", "x", 1204.5},
		{28, "22/11/2026", "y", "1.317,25"},
	})
	wb, err = Read("bao-cao.xlsx", moved)
	if err != nil {
		t.Fatal(err)
	}
	if got := values(table.Read(wb, ref)); !slices.Equal(got["revenue"], []string{"1317.25 tr@11-22", "1204.5 tr@11-21"}) {
		t.Fatalf("reordered: %v", got)
	}

	// A missing column: unmatched, named.
	short := workbook(t, []string{"Ngày", "Số đơn"}, [][]any{{"21/11/2026", 31}})
	wb, err = Read("bao-cao.xlsx", short)
	if err != nil {
		t.Fatal(err)
	}
	res = table.Read(wb, ref)
	if res.Status != "unmatched" || !slices.Equal(res.Missing, []string{"Doanh thu (tr)"}) {
		t.Fatalf("missing column: %+v", res)
	}
}

func TestCSV(t *testing.T) {
	tpl := Template{Tables: []Table{{Sheet: "CSV", HeaderRow: 1, Columns: []Column{{Key: "revenue", Header: "Doanh thu", Unit: "tr"}, {Key: "rate", Header: "Tỷ lệ"}}}}}
	for name, body := range map[string]string{
		"semicolon": "Doanh thu;Tỷ lệ\n\"1.204,5\";\"12,5%\"\n2.318,75 tr;-3%\n",
		"comma":     "Doanh thu,Tỷ lệ\n\"1.204,5\",12.5%\n\"2.318,75 tr\",-3%\n",
		"bom":       "\xef\xbb\xbfTỷ lệ;Doanh thu\n12,5%;1.204,5\n-3%;2.318,75 tr\n",
	} {
		wb, err := Read("so-lieu.csv", []byte(body))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		got := values(tpl.Read(wb, ref))
		if !slices.Equal(got["revenue"], []string{"2318.75 tr@"}) || !slices.Equal(got["rate"], []string{"-3 %@"}) {
			t.Errorf("%s: %v", name, got)
		}
	}
}

func TestRefusals(t *testing.T) {
	if _, err := Read("macro.xlsm", []byte("PK\x03\x04rest")); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("xlsm: %v", err)
	}
	if _, err := Read("fake.xlsx", []byte("not a zip")); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("not a zip: %v", err)
	}
	if _, err := Read("broken.xlsx", []byte("PK\x03\x04broken")); !errors.Is(err, ErrUnreadable) {
		t.Fatalf("broken zip: %v", err)
	}
	if _, err := Read("big.csv", bytes.Repeat([]byte("a"), MaxFileBytes+1)); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("too large: %v", err)
	}
	for name, tpl := range map[string]Template{
		"empty":         {},
		"bad cell":      {Cells: []CellField{{Key: "a", Sheet: "S", Cell: "1A"}}},
		"same key":      {Cells: []CellField{{Key: "a", Sheet: "S", Cell: "A1"}, {Key: "a", Sheet: "S", Cell: "A2"}}},
		"no header":     {Tables: []Table{{Sheet: "S", HeaderRow: 1, Columns: []Column{{Key: "a", Header: " "}}}}},
		"no header row": {Tables: []Table{{Sheet: "S", Columns: []Column{{Key: "a", Header: "x"}}}}},
	} {
		if err := tpl.Valid(); !errors.Is(err, ErrTemplate) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// A sheet that is not there: every field missing.
	wb, err := Read("x.csv", []byte("a,b\n1,2\n"))
	if err != nil {
		t.Fatal(err)
	}
	res := table.Read(wb, ref)
	if res.Status != "unmatched" || !strings.Contains(strings.Join(res.Missing, "|"), "Số đơn") {
		t.Fatalf("missing sheet: %+v", res)
	}
}
