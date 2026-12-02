package render

import (
	"errors"
	"strings"
	"testing"
)

// FuzzDocument feeds arbitrary text to both outputs: neither may panic or
// fail with anything but ErrRefused, and what they emit must stay inert.
// The check parses the HTML rather than searching the bytes, since text may
// legitimately read "javascript:" or "onclick=" once escaped.
func FuzzDocument(f *testing.F) {
	for _, src := range attackCorpus() {
		f.Add(src)
	}
	f.Add(featureText)
	f.Add(nestedList(70))
	f.Fuzz(func(t *testing.T, src string) {
		doc, err := Document(src, hostileResolvers)
		if err != nil && !errors.Is(err, ErrRefused) {
			t.Fatalf("Document: %v", err)
		}
		for _, s := range doc.Sections {
			checkFuzzOutput(t, string(s.HTML))
		}
		deck, err := Slides(src, src, hostileResolvers)
		if err != nil && !errors.Is(err, ErrRefused) {
			t.Fatalf("Slides: %v", err)
		}
		checkFuzzOutput(t, string(deck))
	})
}

func checkFuzzOutput(t *testing.T, h string) {
	t.Helper()
	if strings.Contains(strings.ToLower(h), "<script") {
		t.Fatalf("<script in %.300q", h)
	}
	if p := inertProblems(h); len(p) > 0 {
		t.Fatalf("%v in %.300q", p, h)
	}
}
