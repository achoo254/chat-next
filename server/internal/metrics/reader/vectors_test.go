package reader

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf16"
)

type vectors struct {
	Numbers []struct {
		Line   string `json:"line"`
		Tokens []struct {
			Text  string `json:"text"`
			Value string `json:"value"`
			Unit  string `json:"unit"`
		} `json:"tokens"`
	} `json:"numbers"`
	Labels []struct {
		Input string `json:"input"`
		Label string `json:"label"`
	} `json:"labels"`
	Headings []struct {
		Line    string `json:"line"`
		Heading bool   `json:"heading"`
	} `json:"headings"`
	Periods []struct {
		Text  string `json:"text"`
		Ref   string `json:"ref"`
		Kind  string `json:"kind"`
		Start string `json:"start"`
		None  bool   `json:"none"`
	} `json:"periods"`
	Conversions []struct {
		Value  string `json:"value"`
		From   string `json:"from"`
		To     string `json:"to"`
		Result string `json:"result"`
		Error  bool   `json:"error"`
	} `json:"conversions"`
	Align []struct {
		Date   string `json:"date"`
		Period string `json:"period"`
		Start  string `json:"start"`
	} `json:"align"`
}

func loadVectors(t *testing.T) vectors {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "spec", "metric-numbers", "test-vectors.json"))
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var v vectors
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatalf("decode vectors: %v", err)
	}
	return v
}

func mustDate(t *testing.T, s string) time.Time {
	t.Helper()
	d, err := time.Parse(time.DateOnly, s)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestVectors(t *testing.T) {
	v := loadVectors(t)
	if len(v.Numbers) == 0 || len(v.Labels) == 0 || len(v.Headings) == 0 || len(v.Periods) == 0 || len(v.Conversions) == 0 || len(v.Align) == 0 {
		t.Fatal("a vector group is empty")
	}
	for _, c := range v.Numbers {
		got := Numbers(c.Line)
		if len(got) != len(c.Tokens) {
			t.Errorf("Numbers(%q) = %+v, want %d tokens", c.Line, got, len(c.Tokens))
			continue
		}
		runes := []rune(c.Line)
		for i, want := range c.Tokens {
			g := got[i]
			if text := string(runes[g.Start:g.End]); text != want.Text || g.Value != want.Value || g.Unit != want.Unit {
				t.Errorf("Numbers(%q)[%d] = %q %q %q, want %q %q %q", c.Line, i, text, g.Value, g.Unit, want.Text, want.Value, want.Unit)
			}
		}
	}
	for _, c := range v.Labels {
		if got := Label(c.Input); got != c.Label {
			t.Errorf("Label(%q) = %q, want %q", c.Input, got, c.Label)
		}
	}
	for _, c := range v.Headings {
		if got := IsHeading(c.Line); got != c.Heading {
			t.Errorf("IsHeading(%q) = %v", c.Line, got)
		}
	}
	for _, c := range v.Periods {
		p, ok := ParsePeriod(c.Text, mustDate(t, c.Ref))
		if c.None {
			if ok {
				t.Errorf("ParsePeriod(%q) = %+v, want none", c.Text, p)
			}
			continue
		}
		start := time.Date(p.Year, time.Month(p.Month), p.Day, 0, 0, 0, 0, time.UTC).Format(time.DateOnly)
		if !ok || p.Kind != c.Kind || start != c.Start {
			t.Errorf("ParsePeriod(%q, %s) = %+v %v, want %s %s", c.Text, c.Ref, p, ok, c.Kind, c.Start)
		}
	}
	for _, c := range v.Conversions {
		got, ok := Convert(c.Value, c.From, c.To)
		if ok == c.Error || ok && got != c.Result {
			t.Errorf("Convert(%s, %q, %q) = %q %v", c.Value, c.From, c.To, got, ok)
		}
	}
	for _, c := range v.Align {
		d := mustDate(t, c.Date)
		y, m, day := Align(d.Year(), int(d.Month()), d.Day(), c.Period)
		if got := time.Date(y, time.Month(m), day, 0, 0, 0, 0, time.UTC).Format(time.DateOnly); got != c.Start {
			t.Errorf("Align(%s, %s) = %s, want %s", c.Date, c.Period, got, c.Start)
		}
	}
}

type templateVector struct {
	Name   string `json:"name"`
	Sample string `json:"sample"`
	Marks  []struct {
		Key    string `json:"key"`
		Needle string `json:"needle"`
	} `json:"marks"`
	Error bool `json:"error"`
	// Title is the title learned; Legacy reads the template as one stored
	// before titles (no title, every field required).
	Title  string `json:"title"`
	Legacy bool   `json:"legacy"`
	Fields []struct {
		Key    string `json:"key"`
		Anchor string `json:"anchor"`
		Block  string `json:"block"`
		Index  int    `json:"index"`
		Unit   string `json:"unit"`
		Label  string `json:"label"`
	} `json:"fields"`
	Ref string `json:"ref"`
	// A read's Ref, when set, is the day its message was sent instead of
	// the vector's; Draft reads it as a text never sent (ReadDraft).
	Reads []struct {
		Ref    string `json:"ref"`
		Draft  bool   `json:"draft"`
		Text   string `json:"text"`
		Status string `json:"status"`
		Values []struct {
			Key    string `json:"key"`
			Value  string `json:"value"`
			Unit   string `json:"unit"`
			Period string `json:"period"`
		} `json:"values"`
		Missing []string `json:"missing"`
	} `json:"reads"`
}

// TestTemplateVectors: learning and reading templates as the TypeScript
// twin does (the web's preview).
func TestTemplateVectors(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "spec", "metric-numbers", "test-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Templates []templateVector `json:"templates"`
	}
	if err := json.Unmarshal(data, &v); err != nil || len(v.Templates) == 0 {
		t.Fatalf("decode template vectors: %v", err)
	}
	for _, c := range v.Templates {
		var marks []Mark
		for _, m := range c.Marks {
			at := strings.Index(c.Sample, m.Needle)
			if at < 0 {
				t.Fatalf("%s: %q not in the sample", c.Name, m.Needle)
			}
			start := len(utf16.Encode([]rune(c.Sample[:at])))
			marks = append(marks, Mark{Key: m.Key, Start: start, End: start + len(utf16.Encode([]rune(m.Needle)))})
		}
		tpl, err := Learn(c.Sample, marks)
		if c.Error {
			if !errors.Is(err, ErrMark) {
				t.Errorf("%s: learned %+v %v", c.Name, tpl, err)
			}
			continue
		}
		if err != nil || len(tpl.Fields) != len(c.Fields) || tpl.Title != c.Title {
			t.Fatalf("%s: %+v %v", c.Name, tpl, err)
		}
		for i, f := range c.Fields {
			got := tpl.Fields[i]
			if got.Key != f.Key || got.Anchor != f.Anchor || got.Block != f.Block || got.Index != f.Index || got.Unit != f.Unit || got.Label != f.Label ||
				got.Required != (c.Title == "") {
				t.Errorf("%s field %d = %+v, want %+v", c.Name, i, got, f)
			}
		}
		if c.Legacy {
			tpl.Title = ""
			for i := range tpl.Fields {
				tpl.Fields[i].Required = true
				tpl.Fields[i].Label = ""
			}
		}
		for i, r := range c.Reads {
			ref := c.Ref
			if r.Ref != "" {
				ref = r.Ref
			}
			res := tpl.Read(r.Text, mustDate(t, ref))
			if r.Draft {
				res = tpl.ReadDraft(r.Text, mustDate(t, ref))
			}
			if res.Status != r.Status || strings.Join(res.Missing, "|") != strings.Join(r.Missing, "|") || len(res.Values) != len(r.Values) {
				t.Errorf("%s read %d = %+v", c.Name, i, res)
				continue
			}
			for j, want := range r.Values {
				got := res.Values[j]
				period := ""
				if got.Period != nil {
					period = time.Date(got.Period.Year, time.Month(got.Period.Month), got.Period.Day, 0, 0, 0, 0, time.UTC).Format(time.DateOnly)
				}
				if got.Key != want.Key || got.Value != want.Value || got.Unit != want.Unit || period != want.Period {
					t.Errorf("%s read %d value %d = %+v (%s), want %+v", c.Name, i, j, got, period, want)
				}
			}
		}
	}
}
