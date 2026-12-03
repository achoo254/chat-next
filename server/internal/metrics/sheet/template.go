package sheet

import (
	"errors"
	"fmt"
	"math"
	"math/big"
	"regexp"
	"strconv"
	"strings"
	"time"

	"app.local/server/internal/metrics/reader"
)

// Bounds of a sheet template.
const (
	MaxFields = 50
	MaxTables = 10
)

// ErrTemplate is a sheet template that cannot be read with.
var ErrTemplate = errors.New("sheet: invalid template")

var keyPattern = regexp.MustCompile(`^[a-z0-9_]{1,40}$`)

// CellField reads one fixed cell (A1) of a sheet.
type CellField struct {
	Key   string `json:"key"`
	Sheet string `json:"sheet"`
	Cell  string `json:"cell"`
	// Unit of a number written bare ("", "%", "k", "tr", "tỷ").
	Unit string `json:"unit"`
}

// Column is a column of a table, found by its header.
type Column struct {
	Key    string `json:"key"`
	Header string `json:"header"`
	Unit   string `json:"unit"`
}

// Table is a range of a sheet with a header row (1-based). With
// DateHeader, each row below gives a value per column for the period its
// date names; without, a column gives its last value.
type Table struct {
	Sheet      string   `json:"sheet"`
	HeaderRow  int      `json:"header_row"`
	DateHeader string   `json:"date_header"`
	Columns    []Column `json:"columns"`
}

// Template is a sheet template: fixed cells and tables.
type Template struct {
	Cells  []CellField `json:"cells"`
	Tables []Table     `json:"tables"`
}

// Value is one value read: Cell is "<sheet>!<A1>".
type Value struct {
	Key    string
	Value  string
	Unit   string
	Period *reader.Period
	Cell   string
}

// Result of reading a file: StatusRead when every cell and column was
// found, StatusUnmatched (with what was missing: headers, or sheet!cell)
// otherwise.
type Result struct {
	Status  string
	Values  []Value
	Missing []string
	// Cells are the cells read, "<sheet>!<A1>", for «Xem gốc».
	Cells []string
}

// Fields returns the keys and units of the template, in order.
func (t Template) Fields() [][2]string {
	var out [][2]string
	for _, c := range t.Cells {
		out = append(out, [2]string{c.Key, c.Unit})
	}
	for _, tb := range t.Tables {
		for _, c := range tb.Columns {
			out = append(out, [2]string{c.Key, c.Unit})
		}
	}
	return out
}

// Valid checks a template: 1 to MaxFields fields with unique keys, cells
// that name a cell, tables with a header row and named columns.
func (t Template) Valid() error {
	keys := map[string]bool{}
	fields := 0
	check := func(key string) error {
		if !keyPattern.MatchString(key) || keys[key] {
			return fmt.Errorf("%w: field key %q must be unique, 1 to 40 of a-z 0-9 _", ErrTemplate, key)
		}
		keys[key] = true
		fields++
		return nil
	}
	for _, c := range t.Cells {
		if err := check(c.Key); err != nil {
			return err
		}
		if _, _, ok := ParseCell(c.Cell); !ok || strings.TrimSpace(c.Sheet) == "" {
			return fmt.Errorf("%w: field %s must name a sheet and a cell", ErrTemplate, c.Key)
		}
	}
	if len(t.Tables) > MaxTables {
		return fmt.Errorf("%w: at most %d tables", ErrTemplate, MaxTables)
	}
	for _, tb := range t.Tables {
		if strings.TrimSpace(tb.Sheet) == "" || tb.HeaderRow < 1 || tb.HeaderRow > MaxRows || len(tb.Columns) == 0 {
			return fmt.Errorf("%w: a table needs a sheet, a header row and columns", ErrTemplate)
		}
		for _, c := range tb.Columns {
			if err := check(c.Key); err != nil {
				return err
			}
			if headerKey(c.Header) == "" {
				return fmt.Errorf("%w: column %s needs a header", ErrTemplate, c.Key)
			}
		}
	}
	if fields == 0 || fields > MaxFields {
		return fmt.Errorf("%w: a template has 1 to %d fields", ErrTemplate, MaxFields)
	}
	return nil
}

// headerKey is what headers are matched by: their label (case, emoji and
// punctuation aside), or the trimmed lowercase text when the label is
// empty (a header that is all digits, like a year).
func headerKey(s string) string {
	if l := reader.Label(s); l != "" {
		return l
	}
	return strings.ToLower(strings.TrimSpace(s))
}

// cellValue reads the number of a cell: a stored number as it is, a text
// with the Vietnamese rules (its first number); ok is false when there is
// none.
func cellValue(c Cell, unit string) (string, string, bool) {
	if c.Numeric {
		r, ok := new(big.Rat).SetString(c.Text)
		if !ok {
			return "", "", false
		}
		s := r.FloatString(10)
		if strings.Contains(s, ".") {
			s = strings.TrimRight(strings.TrimRight(s, "0"), ".")
		}
		if s == "-0" {
			s = "0"
		}
		return s, unit, true
	}
	nums := reader.Numbers(c.Text)
	if len(nums) == 0 {
		return "", "", false
	}
	u := nums[0].Unit
	if u == "" {
		u = unit
	}
	return nums[0].Value, u, true
}

// excelEpoch is day 0 of Excel's date serials (the 1900 system as written
// by every current spreadsheet).
var excelEpoch = time.Date(1899, 12, 30, 0, 0, 0, 0, time.UTC)

// datePeriod is the period a date cell names: an Excel date serial, or a
// text such as 30/11/2026 or 11/2026.
func datePeriod(c Cell, ref time.Time) *reader.Period {
	if c.Numeric {
		f, err := strconv.ParseFloat(c.Text, 64)
		if err != nil || f < 1 || f > 2_958_465 {
			return nil
		}
		d := excelEpoch.AddDate(0, 0, int(math.Floor(f)))
		return &reader.Period{Kind: "day", Year: d.Year(), Month: int(d.Month()), Day: d.Day()}
	}
	if p, ok := reader.ParsePeriod(c.Text, ref); ok {
		return &p
	}
	return nil
}

// Read reads the template against a workbook written about ref (the date
// texts without a year are taken against).
func (t Template) Read(wb Workbook, ref time.Time) Result {
	var res Result
	for _, cf := range t.Cells {
		sh := wb.Find(cf.Sheet)
		col, row, ok := ParseCell(cf.Cell)
		where := cf.Sheet + "!" + strings.ToUpper(cf.Cell)
		if sh == nil || !ok {
			res.Missing = append(res.Missing, where)
			continue
		}
		v, u, ok := cellValue(sh.At(row, col), cf.Unit)
		if !ok {
			res.Missing = append(res.Missing, where)
			continue
		}
		res.Values = append(res.Values, Value{Key: cf.Key, Value: v, Unit: u, Cell: where})
		res.Cells = append(res.Cells, where)
	}
	for _, tb := range t.Tables {
		readTable(wb, tb, ref, &res)
	}
	if len(res.Missing) == 0 && len(res.Values) > 0 {
		res.Status = reader.StatusRead
	} else {
		res.Status = reader.StatusUnmatched
	}
	return res
}

func readTable(wb Workbook, tb Table, ref time.Time, res *Result) {
	sh := wb.Find(tb.Sheet)
	missingAll := func() {
		for _, c := range tb.Columns {
			res.Missing = append(res.Missing, c.Header)
		}
		if tb.DateHeader != "" {
			res.Missing = append(res.Missing, tb.DateHeader)
		}
	}
	if sh == nil || tb.HeaderRow > len(sh.Rows) {
		missingAll()
		return
	}
	header := tb.HeaderRow - 1
	at := map[string]int{}
	for c, cell := range sh.Rows[header] {
		if k := headerKey(cell.Text); k != "" {
			if _, seen := at[k]; !seen {
				at[k] = c
			}
		}
	}
	dateCol := -1
	if tb.DateHeader != "" {
		c, ok := at[headerKey(tb.DateHeader)]
		if !ok {
			res.Missing = append(res.Missing, tb.DateHeader)
			return
		}
		dateCol = c
	}
	for _, col := range tb.Columns {
		c, ok := at[headerKey(col.Header)]
		if !ok {
			res.Missing = append(res.Missing, col.Header)
			continue
		}
		found := false
		for r := len(sh.Rows) - 1; r > header; r-- {
			v, u, ok := cellValue(sh.At(r, c), col.Unit)
			if !ok {
				continue
			}
			value := Value{Key: col.Key, Value: v, Unit: u, Cell: sh.Name + "!" + CellName(c, r)}
			if dateCol >= 0 {
				p := datePeriod(sh.At(r, dateCol), ref)
				if p == nil {
					continue
				}
				value.Period = p
				res.Cells = append(res.Cells, sh.Name+"!"+CellName(dateCol, r))
			}
			res.Values = append(res.Values, value)
			res.Cells = append(res.Cells, value.Cell)
			found = true
			if dateCol < 0 {
				break // without dates, a column gives its last value
			}
		}
		if !found {
			res.Missing = append(res.Missing, col.Header)
		}
	}
}
