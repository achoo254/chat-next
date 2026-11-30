package namemarks

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"
)

const (
	key   = "0123456789abcdef"
	other = "fedcba9876543210"
)

func run() Run {
	return Run{Key: key, Owner: 1, Allowed: map[int64]bool{5: true, 6: true, maxID: true}}
}

func TestKeys(t *testing.T) {
	a, b := NewKey(), NewKey()
	if !ValidKey(a) || !ValidKey(b) || a == b {
		t.Fatalf("keys %q and %q", a, b)
	}
	for _, bad := range []string{"", key[1:], key + "0", strings.ToUpper(key), key[:15] + "g", key + "\n"} {
		if ValidKey(bad) {
			t.Errorf("%q is a valid key", bad)
		}
	}
}

func TestShow(t *testing.T) {
	names := map[int64]string{5: "Lan", 6: "{{u:5}}"}
	name := func(id int64) string {
		if n, ok := names[id]; ok {
			return n
		}
		return Unknown
	}
	for text, want := range map[string]string{
		"{{u:5}} chờ {{u:6}}":         "Lan chờ {{u:5}}", // a name is never replaced again
		"{{u:5}}{{u:5}}":              "LanLan",
		"{{{u:5}}}":                   "{Lan}",
		"{{u:7}}":                     Unknown,
		"{{u:0}} {{u:05}}":            Unknown + " " + Unknown,
		"{{u:9007199254740992}}":      Unknown,
		"{{u:99999999999999999999}}":  Unknown,
		"{{u:5:" + key + "}} {{u:a}}": "{{u:5:" + key + "}} {{u:a}}",
		"{ {u:5}} {{u:5}":             "{ {u:5}} {{u:5}",
	} {
		if got := Show(text, name); got != want {
			t.Errorf("Show(%q) = %q, want %q", text, got, want)
		}
	}
	if got := IDs("{{u:6}} {{u:5}} {{u:6}} {{u:0}} {{u:9007199254740991}} {{u:9007199254740992}}"); !slices.Equal(got, []int64{6, 5, maxID}) {
		t.Errorf("IDs = %v", got)
	}
}

func TestStore(t *testing.T) {
	m := func(id, k string) string { return "{{u:" + id + ":" + k + "}}" }
	for text, want := range map[string]string{
		"không có mã":                          "không có mã",
		m("5", key) + " và " + m("6", key):     "{{u:5}} và {{u:6}}",
		m("9007199254740991", key):             "{{u:9007199254740991}}",
		m("1", key) + " nợ":                    Owner + " nợ",
		m("7", key):                            Unknown, // not given to the run
		m("0", key) + m("05", key):             Unknown + Unknown,
		m("99999999999999999999", key):         Unknown,
		m("5", other):                          "{ {u:5:" + other + "}}",
		"{{u:5}}":                              "{ {u:5}}",
		"{{u:a:" + key + "}}":                  "{ {u:a:" + key + "}}",
		"{{u:" + m("5", key) + "}}":            "{ {u:{{u:5}}}}",
		"{" + m("5", key) + "}":                "{{{u:5}}}",
		"{{{u:5}}":                             "{{ {u:5}}",
		"{{u:5:" + strings.ToUpper(key) + "}}": "{ {u:5:" + strings.ToUpper(key) + "}}",
	} {
		got := run().Store(text)
		if got != want {
			t.Errorf("Store(%q) = %q, want %q", text, got, want)
		}
		// Only what the run was given can be read back.
		for _, id := range IDs(got) {
			if !run().Allowed[id] {
				t.Errorf("Store(%q) kept the mark of %d", text, id)
			}
		}
	}
	// What a run reads comes back the same.
	for _, text := range []string{"{{u:5}} chờ {{u:6}}", "chữ thường"} {
		if got := run().Store(Keyed(text, key)); got != text {
			t.Errorf("%q came back as %q", text, got)
		}
	}
	if got := run().Plain(m("5", key) + " {{u:5}} " + m("5", other)); got != Unknown+" {{u:5}} "+m("5", other) {
		t.Errorf("Plain = %q", got)
	}
	if !run().Marked("x"+m("7", key)) || run().Marked(m("5", other)+"{{u:5}}") {
		t.Error("Marked only counts the run's own key")
	}
}

// Nothing put in place of a run's mark is larger than the mark.
func TestReplacementsAreNotLarger(t *testing.T) {
	shortest := len("{{u:1:" + key + "}}")
	for _, text := range []string{Owner, Unknown, Deleted} {
		if text != Deleted && len(text) > shortest {
			t.Errorf("%q is larger than a mark", text)
		}
		if utf8.RuneCountInString(text) > NameMax {
			t.Errorf("%q is longer than a name", text)
		}
	}
}

func TestLength(t *testing.T) {
	for text, want := range map[string]int{
		"":                          0,
		"Đỏ":                        2,
		"a {{u:5}} b":               4 + NameMax,
		"{{u:5}}{{u:900719925474}}": 2 * NameMax,
		"{ {u:5}}":                  8,
	} {
		if got := Length(text); got != want {
			t.Errorf("Length(%q) = %d, want %d", text, got, want)
		}
	}
	// Shown with the longest names, a text stays within its length.
	text := "a {{u:5}}, {{u:6}}"
	if shown := Show(text, func(int64) string { return strings.Repeat("Đ", NameMax) }); utf8.RuneCountInString(shown) > Length(text) {
		t.Errorf("%d characters shown, %d counted", utf8.RuneCountInString(shown), Length(text))
	}
}

// sample is a result with mark in each text it holds.
func sample(mark string) string {
	return fmt.Sprintf(`{"asker":{"user_id":"5","name":%[1]q,"role":%[1]q,"projects":[%[1]q],"summary":%[1]q},
		"intent":{"need":%[1]q,"subtext":%[1]q},"context":{"summary":%[1]q,"dm":%[1]q,"groups":%[1]q},
		"facts":[{"text":%[1]q,"source":%[1]q,"ref":%[1]q,"url":"https://a.example/?x=1&y=<2>"},{"text":"b","url":%[1]q}],
		"missing_sources":[%[1]q],"drafts":[{"text":"nháp","tone":"gọn"}],"reply_to_seq":12345678901234567890,
		"open_items":[{"user_id":"5","text":%[1]q}],"repo_prompt":{"project":"p","why":%[1]q,"prompt":"q"},
		"pasted_context":%[1]q,"newer":{"need":%[1]q,"n":1.50}}`, mark)
}

func TestResult(t *testing.T) {
	mark := "{{u:5:" + key + "}}"
	stored, err := run().StoreResult([]byte(sample(mark)))
	if err != nil {
		t.Fatal(err)
	}
	// The marks of the texts the owner reads, Unknown in the plain ones, the
	// link gone, and nothing else touched.
	want := strings.ReplaceAll(sample("M"), `"M"`, `"{{u:5}}"`)
	for _, plain := range []string{`"name":`, `"role":`, `"source":`, `"ref":`} {
		want = strings.ReplaceAll(want, plain+`"{{u:5}}"`, plain+`"`+Unknown+`"`)
	}
	for _, plain := range []string{`"projects":[`, `"missing_sources":[`} {
		want = strings.ReplaceAll(want, plain+`"{{u:5}}"`, plain+`"`+Unknown+`"`)
	}
	want = strings.ReplaceAll(want, `"text":"b","url":"{{u:5}}"`, `"text":"b"`)
	want = strings.ReplaceAll(want, `"pasted_context":"{{u:5}}","newer":{"need":"{{u:5}}"`, `"pasted_context":"`+mark+`","newer":{"need":"`+mark+`"`)
	if !sameJSON(t, stored, []byte(want)) {
		t.Fatalf("stored\n%s\nwant\n%s", stored, want)
	}
	for _, exact := range []string{"12345678901234567890", "1.50", "x=1&y=<2>"} {
		if !strings.Contains(string(stored), exact) {
			t.Errorf("%s did not stay as it was", exact)
		}
	}
	if ids, err := ResultIDs(stored); err != nil || !slices.Equal(ids, []int64{5}) {
		t.Fatalf("ids %v, %v", ids, err)
	}

	shown, err := ShowResult(stored, func(int64) string { return `Lan "{{u:6}}"` })
	if err != nil {
		t.Fatal(err)
	}
	var r struct {
		Asker  struct{ Name, Summary string }
		Intent struct{ Need string }
		Facts  []struct{ Text, Ref string }
		Pasted string `json:"pasted_context"`
	}
	if err := json.Unmarshal(shown, &r); err != nil {
		t.Fatal(err)
	}
	lan := `Lan "{{u:6}}"`
	if r.Asker.Summary != lan || r.Intent.Need != lan || r.Facts[0].Text != lan || r.Asker.Name != Unknown || r.Facts[0].Ref != Unknown || r.Pasted != mark {
		t.Fatalf("shown %+v", r)
	}
}

// A text that is sent as it is refuses the result with a mark of the run,
// and stays as it is with anything that only looks like one.
func TestResultRefusesMarksInSentTexts(t *testing.T) {
	for _, field := range []string{
		`{"drafts":[{"text":"a"},{"text":%q}]}`, `{"drafts":[{"text":"a","tone":%q}]}`,
		`{"repo_prompt":{"project":%q}}`, `{"repo_prompt":{"prompt":%q}}`,
	} {
		if _, err := run().StoreResult(fmt.Appendf(nil, field, "x {{u:5:"+key+"}}")); !errors.Is(err, ErrMarkSent) {
			t.Errorf("%s: %v", field, err)
		}
		for _, text := range []string{"{{u:5}}", "{{u:5:" + other + "}}", "{{u:"} {
			in := fmt.Appendf(nil, field, text)
			if out, err := run().StoreResult(in); err != nil || string(out) != string(in) {
				t.Errorf("%s: %s, %v", in, out, err)
			}
		}
	}
}

// Values of another kind than expected are left alone, byte for byte.
func TestResultOfAnotherShape(t *testing.T) {
	for _, in := range []string{
		`{}`, `null`, `[]`, `{"asker":null,"intent":"{{u:5}}","facts":{"0":{"text":"{{u:5}}"}},"drafts":7}`,
		`{"context":{"summary":["{{u:5}}"]},"open_items":["{{u:5}}",null,{"text":3}]}`, `{"need":"\ud800"}`,
	} {
		stored, err := run().StoreResult([]byte(in))
		if err != nil || string(stored) != in {
			t.Errorf("stored %s as %s, %v", in, stored, err)
		}
		shown, err := ShowResult([]byte(in), func(int64) string { return "Lan" })
		if err != nil || string(shown) != in {
			t.Errorf("showed %s as %s, %v", in, shown, err)
		}
	}
}

func TestFind(t *testing.T) {
	var f Finder
	for name, id := range map[string]int64{"Minh": 5, "Minh Anh": 6, "Anh Tuấn": 7, "Bảo  CEO": 8, "Lan (KT)": 9, "": 10} {
		f.Add(name, id)
	}
	f.Add("Minh", 11)
	f.Add("Minh", 5)
	for text, want := range map[string][]string{
		"Minh Anh chờ":       {"Minh Anh"},
		"Minh Anh và Minh":   {"Minh Anh", "Minh"},
		"gửi Minh Anh Tuấn":  {"Minh Anh", "Anh Tuấn"},
		"Minhh, xMinh, minh": nil,
		"(Minh), Minh.":      {"Minh", "Minh"},
		"Anh Bảo\n CEO hỏi":  {"Bảo CEO"},
		"hỏi Lan (KT)nhé":    {"Lan (KT)"},
		"Anh Tuấn":           {"Anh Tuấn"}, // as separate accents
		"Minh́":              nil,
		"":                   nil,
	} {
		text = Normal(text, false)
		var got []string
		for _, m := range f.Find(text) {
			got = append(got, text[m.Start:m.End])
			if text[m.Start:m.End] == "Minh" && !slices.Equal(m.IDs, []int64{5, 11}) {
				t.Errorf("Minh is %v", m.IDs)
			}
		}
		if !slices.Equal(got, want) {
			t.Errorf("Find(%q) = %q, want %q", text, got, want)
		}
	}
	if got := (&Finder{}).Find("Minh"); got != nil {
		t.Errorf("an empty finder found %v", got)
	}
}

func TestNormal(t *testing.T) {
	if got := Normal(" a \t b\r\n  c d ", false); got != "a b c d" {
		t.Errorf("%q", got)
	}
	if got := Normal(" a \t b \r\n  c d ", true); got != "a b\nc\nd" {
		t.Errorf("%q", got)
	}
}

func sameJSON(t *testing.T, a, b []byte) bool {
	t.Helper()
	var out [2]string
	for i, in := range [][]byte{a, b} {
		d := json.NewDecoder(strings.NewReader(string(in)))
		d.UseNumber()
		var v any
		if err := d.Decode(&v); err != nil {
			t.Fatal(err)
		}
		text, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		out[i] = string(text)
	}
	return out[0] == out[1]
}
