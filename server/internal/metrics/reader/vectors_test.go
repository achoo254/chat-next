package reader

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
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
