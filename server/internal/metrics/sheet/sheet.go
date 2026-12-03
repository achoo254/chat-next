// Package sheet reads the files of a metric board's file source (ADR 0036):
// Excel workbooks (.xlsx, through excelize) and CSV files (the standard
// library, "," or ";" found from the header line), into plain grids of cell
// texts, and reads sheet templates against them: fixed cells, or a table
// found by its header row whose columns are named by their header (so
// moving columns around changes nothing).
//
// Safety: a workbook is only parsed, never run (no macro is executed, and
// .xlsm is refused); formulas give the value the file stores as their last
// result; the file size, the unpacked size, the sheets and the cells read
// are bounded.
package sheet

import (
	"bytes"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/xuri/excelize/v2"
)

// Limits of one file.
const (
	MaxFileBytes = 10 << 20
	// maxUnzipBytes bounds what a workbook unpacks to (zip bombs).
	maxUnzipBytes = 64 << 20
	MaxSheets     = 50
	// MaxCells bounds the cells kept over all sheets.
	MaxCells = 200_000
	// MaxRows and MaxCols bound one sheet.
	MaxRows = 20_000
	MaxCols = 200
)

// Errors of reading a file.
var (
	ErrTooLarge    = errors.New("sheet: the file is too large")
	ErrUnsupported = errors.New("sheet: only .xlsx and .csv files are read")
	ErrUnreadable  = errors.New("sheet: the file cannot be read")
)

// Cell is one cell: its text, and whether the file stores it as a number
// (then Text is the plain number, "1234.5", whatever the cell's format).
type Cell struct {
	Text    string
	Numeric bool
}

// Sheet is one sheet: rows of cells, from A1.
type Sheet struct {
	Name string
	Rows [][]Cell
}

// Workbook is a read file.
type Workbook struct {
	Sheets []Sheet
}

// Find returns the sheet named name (case-insensitive), nil when none.
func (w Workbook) Find(name string) *Sheet {
	for i := range w.Sheets {
		if strings.EqualFold(w.Sheets[i].Name, name) {
			return &w.Sheets[i]
		}
	}
	return nil
}

// At returns the cell at row, col (0-based), empty past the end.
func (s *Sheet) At(row, col int) Cell {
	if row < 0 || row >= len(s.Rows) || col < 0 || col >= len(s.Rows[row]) {
		return Cell{}
	}
	return s.Rows[row][col]
}

// Kind of a file, from its name and content.
func Kind(name string, data []byte) (string, error) {
	lower := strings.ToLower(name)
	switch {
	case strings.HasSuffix(lower, ".xlsx") && bytes.HasPrefix(data, []byte("PK\x03\x04")):
		return "xlsx", nil
	case strings.HasSuffix(lower, ".csv") && utf8.Valid(bytes.TrimPrefix(data, []byte("\xef\xbb\xbf"))):
		return "csv", nil
	default:
		return "", ErrUnsupported
	}
}

// Read reads a file named name.
func Read(name string, data []byte) (Workbook, error) {
	if len(data) > MaxFileBytes {
		return Workbook{}, ErrTooLarge
	}
	kind, err := Kind(name, data)
	if err != nil {
		return Workbook{}, err
	}
	if kind == "csv" {
		return readCSV(data)
	}
	return readXLSX(data)
}

func readXLSX(data []byte) (Workbook, error) {
	f, err := excelize.OpenReader(bytes.NewReader(data), excelize.Options{
		RawCellValue:      true,
		UnzipSizeLimit:    maxUnzipBytes,
		UnzipXMLSizeLimit: maxUnzipBytes,
	})
	if err != nil {
		if errors.Is(err, excelize.ErrWorkbookFileFormat) || errors.Is(err, excelize.ErrOptionsUnzipSizeLimit) {
			return Workbook{}, ErrUnreadable
		}
		return Workbook{}, fmt.Errorf("%w: %w", ErrUnreadable, err)
	}
	defer func() { _ = f.Close() }()
	names := f.GetSheetList()
	if len(names) > MaxSheets {
		names = names[:MaxSheets]
	}
	var wb Workbook
	cells := 0
	for _, name := range names {
		sh := Sheet{Name: name}
		rows, err := f.Rows(name)
		if err != nil {
			return Workbook{}, fmt.Errorf("%w: %w", ErrUnreadable, err)
		}
		r := 0
		for rows.Next() && r < MaxRows && cells < MaxCells {
			cols, err := rows.Columns(excelize.Options{RawCellValue: true})
			if err != nil {
				_ = rows.Close()
				return Workbook{}, fmt.Errorf("%w: %w", ErrUnreadable, err)
			}
			if len(cols) > MaxCols {
				cols = cols[:MaxCols]
			}
			row := make([]Cell, len(cols))
			for c, text := range cols {
				// Raw values: a number the file stores (a formula's too, as
				// its last result) reads as a plain number whatever its format.
				row[c] = Cell{Text: text, Numeric: isPlainNumber(text)}
			}
			cells += len(row)
			sh.Rows = append(sh.Rows, row)
			r++
		}
		_ = rows.Close()
		wb.Sheets = append(wb.Sheets, sh)
	}
	return wb, nil
}

// isPlainNumber reports a number written as a program writes it ("-1234.5",
// "1.2E+3").
func isPlainNumber(s string) bool {
	_, err := strconv.ParseFloat(s, 64)
	return err == nil && !strings.ContainsAny(s, ", ")
}

func readCSV(data []byte) (Workbook, error) {
	data = bytes.TrimPrefix(data, []byte("\xef\xbb\xbf"))
	first, _, _ := bytes.Cut(data, []byte("\n"))
	r := csv.NewReader(bytes.NewReader(data))
	// A semicolon in the first line and more of them than commas: the
	// European and Vietnamese spreadsheets' separator (their decimal mark
	// is the comma).
	if bytes.Count(first, []byte(";")) > bytes.Count(first, []byte(",")) {
		r.Comma = ';'
	}
	r.FieldsPerRecord = -1
	r.LazyQuotes = true
	sh := Sheet{Name: "CSV"}
	cells := 0
	for len(sh.Rows) < MaxRows && cells < MaxCells {
		rec, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return Workbook{}, fmt.Errorf("%w: %w", ErrUnreadable, err)
		}
		if len(rec) > MaxCols {
			rec = rec[:MaxCols]
		}
		row := make([]Cell, len(rec))
		for i, text := range rec {
			row[i] = Cell{Text: strings.TrimSpace(text)}
		}
		cells += len(row)
		sh.Rows = append(sh.Rows, row)
	}
	return Workbook{Sheets: []Sheet{sh}}, nil
}

// cellName is the A1 name of a 0-based column and row.
func cellName(col, row int) string {
	name, err := excelize.CoordinatesToCellName(col+1, row+1)
	if err != nil {
		return ""
	}
	return name
}

// CellName is the A1 name of a 0-based column and row ("" out of range).
func CellName(col, row int) string { return cellName(col, row) }

// ParseCell returns the 0-based column and row of an A1 name.
func ParseCell(name string) (int, int, bool) {
	col, row, err := excelize.CellNameToCoordinates(strings.ToUpper(strings.TrimSpace(name)))
	if err != nil || col > MaxCols || row > MaxRows {
		return 0, 0, false
	}
	return col - 1, row - 1, true
}
