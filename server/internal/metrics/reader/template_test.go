package reader

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
	"unicode/utf16"
)

// sample is a made-up weekly report; every number is fake.
const sample = `📊 KPI THÁNG 11/2026
• Doanh thu: 3.718,4 tr (+41%)
• Thực tế / kế hoạch: 512 tr / 498 tr
• Khách mới → ròng +17
Ghi chú: số tạm tính`

// markOf returns the mark of the n-th occurrence (0-based) of needle in
// text, in UTF-16 offsets.
func markOf(t *testing.T, key, text, needle string, n int) Mark {
	t.Helper()
	at := -1
	for i := 0; i <= n; i++ {
		next := strings.Index(text[at+1:], needle)
		if next < 0 {
			t.Fatalf("%q not found", needle)
		}
		at += 1 + next
	}
	start := len(utf16.Encode([]rune(text[:at])))
	return Mark{Key: key, Start: start, End: start + len(utf16.Encode([]rune(needle)))}
}

var ref = time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC)

func learnSample(t *testing.T) Template {
	t.Helper()
	tpl, err := Learn(sample, []Mark{
		markOf(t, "revenue", sample, "3.718,4", 0),
		markOf(t, "actual", sample, "512", 0),
		markOf(t, "plan", sample, "498", 0),
		markOf(t, "net_new", sample, "+17", 0),
	})
	if err != nil {
		t.Fatal(err)
	}
	return tpl
}

func TestLearn(t *testing.T) {
	tpl := learnSample(t)
	// The sample has a title, so its fields are optional.
	want := []Field{
		{Key: "revenue", Anchor: "doanh thu", Block: "kpi tháng", Index: 0, Unit: "tr", Label: "doanh thu"},
		{Key: "actual", Anchor: "thực tế kế hoạch", Block: "kpi tháng", Index: 0, Unit: "tr", Label: "thực tế kế hoạch"},
		{Key: "plan", Anchor: "thực tế kế hoạch", Block: "kpi tháng", Index: 1, Unit: "tr", Label: "thực tế kế hoạch"},
		{Key: "net_new", Anchor: "khách mới ròng", Block: "kpi tháng", Index: 0, Unit: "", Label: "khách mới ròng"},
	}
	if tpl.Title != "kpi tháng" || len(tpl.Fields) != len(want) {
		t.Fatalf("fields %+v", tpl.Fields)
	}
	for i, f := range tpl.Fields {
		if f != want[i] {
			t.Errorf("field %d = %+v, want %+v", i, f, want[i])
		}
	}
	if err := tpl.Valid(); err != nil {
		t.Fatal(err)
	}
	// The template keeps labels only, never a value.
	for _, f := range tpl.Fields {
		if strings.ContainsAny(f.Anchor+f.Block, "0123456789") {
			t.Fatalf("a label holds digits: %+v", f)
		}
	}
}

func TestLearnRejects(t *testing.T) {
	for name, marks := range map[string][]Mark{
		"none":             nil,
		"not on a number":  {markOf(t, "x", sample, "Doanh", 0)},
		"bad key":          {markOf(t, "Bad Key", sample, "512", 0)},
		"same key twice":   {markOf(t, "a", sample, "512", 0), markOf(t, "a", sample, "498", 0)},
		"same number":      {markOf(t, "a", sample, "512", 0), markOf(t, "b", sample, "512", 0)},
		"a date":           {markOf(t, "a", sample, "11/2026", 0)},
		"past the number":  {{Key: "a", Start: markOf(t, "a", sample, "512", 0).Start, End: markOf(t, "a", sample, "498", 0).End}},
		"negative offsets": {{Key: "a", Start: -2, End: 1}},
	} {
		if _, err := Learn(sample, marks); !errors.Is(err, ErrMark) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := Learn("12 người", []Mark{{Key: "a", Start: 0, End: 2}}); !errors.Is(err, ErrMark) {
		t.Errorf("a number without words before it: %v", err)
	}
}

func TestRead(t *testing.T) {
	tpl := learnSample(t)
	next := `📊 KPI THÁNG 12/2026
• Doanh thu: 3.100 (+5%)
• Thực tế / kế hoạch: 1,2 tỷ / 980 tr
• Khách mới → ròng -4`
	res := tpl.Read(next, ref)
	if res.Status != StatusRead || len(res.Missing) != 0 || len(res.Values) != 4 {
		t.Fatalf("read: %+v", res)
	}
	want := map[string][2]string{"revenue": {"3100", "tr"}, "actual": {"1.2", "tỷ"}, "plan": {"980", "tr"}, "net_new": {"-4", ""}}
	for _, v := range res.Values {
		w := want[v.Key]
		if v.Value != w[0] || v.Unit != w[1] {
			t.Errorf("%s = %s %s, want %v", v.Key, v.Value, v.Unit, w)
		}
		if v.Period == nil || *v.Period != (Period{Kind: "month", Year: 2026, Month: 12, Day: 1}) {
			t.Errorf("%s period %+v", v.Key, v.Period)
		}
	}

	// With a title, a missing line yields no value; no field at all is unmatched.
	partial := tpl.Read("KPI THÁNG 12/2026\n• Doanh thu: 3.100", ref)
	if partial.Status != StatusRead || len(partial.Values) != 1 || len(partial.Missing) != 0 {
		t.Fatalf("partial: %+v", partial)
	}
	if res := tpl.Read("KPI THÁNG 12/2026\nChưa chốt số", ref); res.Status != StatusUnmatched || len(res.Missing) != 3 {
		t.Fatalf("title only: %+v", res)
	}

	other := tpl.Read("Chúc cả nhà cuối tuần vui vẻ, 2 ngày nghỉ nhé", ref)
	if other.Status != StatusIgnored || len(other.Values) != 0 {
		t.Fatalf("another message: %+v", other)
	}

	// The same lines under another heading are another block.
	moved := strings.Replace(next, "KPI THÁNG", "CHI NHÁNH", 1)
	if res := tpl.Read(moved, ref); res.Status != StatusIgnored {
		t.Fatalf("another block: %+v", res)
	}

	// No period in the heading: the caller derives it from the message time.
	bare := strings.Replace(next, "📊 KPI THÁNG 12/2026", "KPI THÁNG", 1)
	if res := tpl.Read(bare, ref); res.Status != StatusRead || res.Values[0].Period != nil {
		t.Fatalf("no period: %+v", res)
	}
}

// TestReadStoredBeforeTitles: a template stored before titles (its spec
// jsonb has none) keeps every field required.
func TestReadStoredBeforeTitles(t *testing.T) {
	var tpl Template
	spec := `{"fields":[{"key":"revenue","anchor":"doanh thu","block":"kpi tháng","index":0,"unit":"tr","required":true},` +
		`{"key":"net_new","anchor":"khách mới ròng","block":"kpi tháng","index":0,"unit":"","required":true}]}`
	if err := json.Unmarshal([]byte(spec), &tpl); err != nil || tpl.Title != "" || tpl.Valid() != nil {
		t.Fatalf("decode: %+v %v", tpl, err)
	}
	partial := tpl.Read("KPI THÁNG 12/2026\n• Doanh thu: 3.100", ref)
	if partial.Status != StatusUnmatched || strings.Join(partial.Missing, "|") != "khách mới ròng" {
		t.Fatalf("partial: %+v", partial)
	}
	if res := tpl.Read("BÁO CÁO KHÁC\nKPI THÁNG 12/2026\n• Doanh thu: 1\n• Khách mới → ròng 2", ref); res.Status != StatusRead {
		t.Fatalf("any title: %+v", res)
	}
	// Learned again, the spec keeps its title.
	learned := learnSample(t)
	body, err := json.Marshal(learned)
	if err != nil || !strings.Contains(string(body), `"title":"kpi tháng"`) {
		t.Fatalf("encode: %s %v", body, err)
	}
}
