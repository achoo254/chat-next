package kb

import (
	"context"
	"testing"
)

// Every outgoing link carries the text it is written with, so a client never
// has to guess which [[ ]] a target belongs to from the target's own title;
// a backlink carries none.
func TestOutgoingLinksCarryTheirWrittenText(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	network := f.doc(f.owner, "Mạng nội bộ văn phòng", "x")
	f.doc(f.owner, "Mạng", "x")
	src := f.doc(f.owner, "Nguồn", "[[ nội bộ ]] và [[mạng|mạng chung]] và [[Không có]]")

	l, err := f.svc.DocumentLinks(ctx, me, src.ID)
	if err != nil {
		t.Fatal(err)
	}
	byWritten := map[string]LinkRef{}
	for _, r := range l.Outgoing {
		byWritten[r.Written] = r
	}
	if r, ok := byWritten["nội bộ"]; !ok || r.DocumentID != network.ID || r.Title != network.Title {
		t.Fatalf("[[ nội bộ ]] -> %+v (present %t), want %s written trimmed", r, ok, network.ID)
	}
	if r, ok := byWritten["mạng"]; !ok || r.Title != "Mạng" || r.DocumentID == network.ID {
		t.Fatalf("[[mạng|…]] -> %+v (present %t), want the document titled Mạng", r, ok)
	}
	if r, ok := byWritten["Không có"]; !ok || r.DocumentID != "" || r.Title != "Không có" {
		t.Fatalf("unresolved link -> %+v (present %t)", r, ok)
	}

	bl, err := f.svc.DocumentLinks(ctx, me, network.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(bl.Backlinks) != 1 || bl.Backlinks[0].Written != "" {
		t.Fatalf("backlinks %+v: want one without written text", bl.Backlinks)
	}
}
