package kb

import (
	"bytes"
	"context"
	"errors"
	"testing"
)

// machine registers a live machine of user and returns its id.
func (f *fixture) machine(user int64, name string, n byte) int64 {
	f.t.Helper()
	var id int64
	if err := f.st.Pool().QueryRow(context.Background(), `
		INSERT INTO machines (tenant_id, user_id, name, os, arch, agent_version, public_key, secret_hash)
		VALUES ($1, $2, $3, 'linux', 'x64', '3.90.0', $4, $5) RETURNING id`,
		tenant, user, name, bytes.Repeat([]byte{n}, 32), bytes.Repeat([]byte{n + 100}, 32)).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *fixture) intelSource(user, chatID int64, title string) IntelSourceList {
	f.t.Helper()
	list, err := f.svc.SetIntelSource(context.Background(), Viewer{user}, IntelSourceInput{ChatID: chatID, Title: title, App: "telegram"}, true, "")
	if err != nil {
		f.t.Fatal(err)
	}
	return list
}

func seq(n int64) *int64 { return &n }

func TestIntelSourcesPerOwner(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	f.joinChat(9001, f.owner)
	f.joinChat(9002, f.owner)
	f.joinChat(9002, f.other)
	list := f.intelSource(f.owner, 9001, "  Tin\x07 an ninh ")
	if len(list.Sources) != 1 || list.Sources[0].Title != "Tin  an ninh" || list.Sources[0].App != "telegram" || list.Sources[0].SeenSeq != nil ||
		list.Sources[0].State != IntelSourceOK || list.Sources[0].HiddenFromAI || list.Reader != nil {
		t.Fatalf("list %+v", list)
	}
	f.intelSource(f.owner, 9002, "Nhóm hai")
	// Adding again only renames.
	if list = f.intelSource(f.owner, 9001, "Tin mới"); len(list.Sources) != 2 || list.Sources[0].Title != "Tin mới" {
		t.Fatalf("list %+v", list)
	}
	// Another owner sees none of them, and has a list of their own.
	other, err := f.svc.IntelSources(ctx, Viewer{f.other})
	if err != nil || len(other.Sources) != 0 || other.Reader != nil {
		t.Fatalf("other %+v %v", other, err)
	}
	if list = f.intelSource(f.other, 9002, "Của người khác"); len(list.Sources) != 1 {
		t.Fatalf("other list %+v", list)
	}
	// A chat the owner is not in cannot be a source.
	f.joinChat(9003, f.other)
	_, err = f.svc.SetIntelSource(ctx, Viewer{f.owner}, IntelSourceInput{ChatID: 9003, Title: "x"}, true, "")
	isErr(t, err, ErrNotFound, "chat of another")
	// Turning off.
	list, err = f.svc.SetIntelSource(ctx, Viewer{f.owner}, IntelSourceInput{ChatID: 9001}, false, "")
	if err != nil || len(list.Sources) != 1 || list.Sources[0].ChatID != 9002 {
		t.Fatalf("after off %+v %v", list, err)
	}
	_, err = f.svc.IntelSources(ctx, Guest)
	isErr(t, err, ErrForbidden, "guest")
}

func TestIntelSourceHiddenFromAI(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	f.joinChat(9101, f.owner)
	f.exec(`UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = 9101 AND user_id = $1`, f.owner)
	_, err := f.svc.SetIntelSource(ctx, Viewer{f.owner}, IntelSourceInput{ChatID: 9101, Title: "Ẩn"}, true, "")
	isErr(t, err, ErrInvalid, "hidden chat")
	f.exec(`UPDATE chat_members SET hidden_from_ai = false WHERE chat_id = 9101 AND user_id = $1`, f.owner)
	f.intelSource(f.owner, 9101, "Hiện")
	// Hidden later: the list says so.
	f.exec(`UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = 9101 AND user_id = $1`, f.owner)
	list, err := f.svc.IntelSources(ctx, Viewer{f.owner})
	if err != nil || len(list.Sources) != 1 || !list.Sources[0].HiddenFromAI {
		t.Fatalf("list %+v %v", list, err)
	}
}

func TestIntelSourcesLimit(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	for i := range int64(IntelSourcesMax) {
		f.joinChat(10_000+i, f.owner)
		f.intelSource(f.owner, 10_000+i, "Nhóm")
	}
	f.joinChat(20_000, f.owner)
	_, err := f.svc.SetIntelSource(ctx, Viewer{f.owner}, IntelSourceInput{ChatID: 20_000, Title: "Thừa"}, true, "")
	isErr(t, err, ErrInvalid, "beyond the limit")
	// One already listed is renamed all the same.
	f.intelSource(f.owner, 10_000, "Đổi tên")
}

func TestIntelReaderOnlyChosenMachineReports(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	pc, mac := f.machine(f.owner, "pc", 1), f.machine(f.owner, "mac", 2)
	theirs := f.machine(f.other, "theirs", 3)
	f.joinChat(9201, f.owner)
	f.intelSource(f.owner, 9201, "Nguồn")

	// Nothing chosen: no machine reads, and none may report.
	reading, err := f.svc.IntelSourcesForReader(ctx, me, pc)
	if err != nil || reading.Reader || len(reading.Sources) != 0 {
		t.Fatalf("reading %+v %v", reading, err)
	}
	_, err = f.svc.ReportIntelSources(ctx, me, pc, nil)
	isErr(t, err, ErrIntelNotReader, "nobody chosen")

	// A machine of someone else cannot be chosen.
	_, err = f.svc.SetIntelReader(ctx, me, theirs, "")
	isErr(t, err, ErrNotFound, "machine of another")

	list, err := f.svc.SetIntelReader(ctx, me, pc, "")
	if err != nil || list.Reader == nil || list.Reader.MachineID != pc || list.Reader.Name != "pc" || list.Reader.Gone {
		t.Fatalf("list %+v %v", list, err)
	}
	reading, err = f.svc.IntelSourcesForReader(ctx, me, pc)
	if err != nil || !reading.Reader || len(reading.Sources) != 1 {
		t.Fatalf("reading %+v %v", reading, err)
	}
	if r, _ := f.svc.IntelSourcesForReader(ctx, me, mac); r.Reader || len(r.Sources) != 0 {
		t.Fatalf("mac reads %+v", r)
	}
	// Another owner's machine with the same id gets nothing of mine.
	if r, _ := f.svc.IntelSourcesForReader(ctx, Viewer{f.other}, pc); r.Reader {
		t.Fatal("another owner reads my sources")
	}

	res, err := f.svc.ReportIntelSources(ctx, me, pc, []IntelSourceUpdate{{ChatID: 9201, SeenSeq: seq(42), State: IntelSourceOK}, {ChatID: 9999, SeenSeq: seq(1), State: IntelSourceOK}})
	if err != nil || res.Updated != 1 {
		t.Fatalf("report %+v %v", res, err)
	}
	_, err = f.svc.ReportIntelSources(ctx, me, mac, []IntelSourceUpdate{{ChatID: 9201, SeenSeq: seq(1), State: IntelSourceOK}})
	isErr(t, err, ErrIntelNotReader, "another machine")
	list, _ = f.svc.IntelSources(ctx, me)
	s := list.Sources[0]
	if s.SeenSeq == nil || *s.SeenSeq != 42 || s.ReadAt == nil || list.Reader.SeenAt == nil {
		t.Fatalf("after report %+v %+v", s, list.Reader)
	}

	// The reader lost its key: every source says so.
	if _, err := f.svc.ReportIntelSources(ctx, me, pc, []IntelSourceUpdate{{ChatID: 9201, SeenSeq: seq(42), State: IntelSourceNoAI}}); err != nil {
		t.Fatal(err)
	}
	list, _ = f.svc.IntelSources(ctx, me)
	if list.Sources[0].State != IntelSourceNoAI {
		t.Fatalf("state %+v", list.Sources[0])
	}
	// Bad states and codes are refused.
	_, err = f.svc.ReportIntelSources(ctx, me, pc, []IntelSourceUpdate{{ChatID: 9201, State: "busy"}})
	isErr(t, err, ErrInvalid, "unknown state")
	_, err = f.svc.ReportIntelSources(ctx, me, pc, []IntelSourceUpdate{{ChatID: 9201, State: IntelSourceError, Error: "Bad Code"}})
	isErr(t, err, ErrInvalid, "bad error code")

	// Moving to the Mac keeps the position and clears the state.
	list, err = f.svc.SetIntelReader(ctx, me, mac, "")
	if err != nil || list.Reader.MachineID != mac || list.Reader.SeenAt != nil || list.Sources[0].State != IntelSourceOK || *list.Sources[0].SeenSeq != 42 {
		t.Fatalf("moved %+v %v", list, err)
	}
	_, err = f.svc.ReportIntelSources(ctx, me, pc, nil)
	isErr(t, err, ErrIntelNotReader, "the former reader")

	// A removed machine shows as gone.
	f.exec(`UPDATE machines SET revoked_at = now() WHERE id = $1`, mac)
	list, _ = f.svc.IntelSources(ctx, me)
	if list.Reader == nil || !list.Reader.Gone || list.Reader.Name != "mac" {
		t.Fatalf("gone %+v", list.Reader)
	}
	// None chosen.
	list, err = f.svc.SetIntelReader(ctx, me, 0, "")
	if err != nil || list.Reader != nil {
		t.Fatalf("none %+v %v", list, err)
	}
}

func TestIntelSourcesImportOnce(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	pc, mac := f.machine(f.owner, "pc", 1), f.machine(f.owner, "mac", 2)
	f.joinChat(9301, f.owner)
	f.joinChat(9302, f.owner)
	f.exec(`UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = 9302 AND user_id = $1`, f.owner)
	f.joinChat(9303, f.other)
	res, err := f.svc.ImportIntelSources(ctx, me, IntelImport{MachineID: pc, HasAI: true, Sources: []IntelImportSource{
		{ChatID: 9301, Title: "Nguồn", App: "telegram", SeenSeq: seq(7)},
		{ChatID: 9302, Title: "Ẩn", App: "telegram"},
		{ChatID: 9303, Title: "Không phải của tôi", App: "telegram"},
		{ChatID: 9304, Title: "Bad", App: "Not An App!"},
	}}, "import-1")
	if err != nil || res.Already || res.Imported != 1 || res.Skipped != 3 || !res.ReaderSet {
		t.Fatalf("import %+v %v", res, err)
	}
	list, _ := f.svc.IntelSources(ctx, me)
	if len(list.Sources) != 1 || *list.Sources[0].SeenSeq != 7 || list.Reader == nil || list.Reader.MachineID != pc {
		t.Fatalf("list %+v", list)
	}
	// A second machine with its own old list changes nothing.
	res, err = f.svc.ImportIntelSources(ctx, me, IntelImport{MachineID: mac, HasAI: true, Sources: []IntelImportSource{{ChatID: 9301, SeenSeq: seq(1)}}}, "import-2")
	if err != nil || !res.Already || res.Imported != 0 || res.ReaderSet {
		t.Fatalf("second import %+v %v", res, err)
	}
	if list, _ = f.svc.IntelSources(ctx, me); *list.Sources[0].SeenSeq != 7 || list.Reader.MachineID != pc {
		t.Fatalf("after second %+v", list)
	}
}

func TestIntelSourcesImportWithoutAIChoosesNoReader(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	pc := f.machine(f.owner, "pc", 1)
	f.joinChat(9401, f.owner)
	res, err := f.svc.ImportIntelSources(ctx, me, IntelImport{MachineID: pc, Sources: []IntelImportSource{{ChatID: 9401, Title: "N", App: "telegram"}}}, "")
	if err != nil || res.Imported != 1 || res.ReaderSet {
		t.Fatalf("import %+v %v", res, err)
	}
	if list, _ := f.svc.IntelSources(ctx, me); list.Reader != nil {
		t.Fatalf("reader %+v", list.Reader)
	}
}

func TestIntelSourcesGoWithTheAccount(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	pc := f.machine(f.gone, "pc", 1)
	f.joinChat(9501, f.gone)
	f.intelSource(f.gone, 9501, "Nguồn")
	if _, err := f.svc.SetIntelReader(ctx, Viewer{f.gone}, pc, ""); err != nil {
		t.Fatal(err)
	}
	f.deleteAccount(f.gone)
	if _, err := f.svc.DeleteAccount(ctx, f.gone); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM kb.intel_sources WHERE owner_id = $1`, f.gone) + f.count(`SELECT count(*) FROM kb.intel_reader WHERE owner_id = $1`, f.gone); n != 0 {
		t.Fatalf("%d rows left", n)
	}
	// A report of a deleted account is refused.
	_, err := f.svc.ReportIntelSources(ctx, Viewer{f.gone}, pc, nil)
	if err == nil || errors.Is(err, ErrIntelNotReader) {
		t.Fatalf("report after deletion: %v", err)
	}
}

// A position never goes back, and a report without one keeps it: only the
// owner turning a source off and on again starts it afresh.
func TestIntelSourcePositionNeverGoesBack(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	pc := f.machine(f.owner, "pc", 1)
	f.joinChat(9601, f.owner)
	f.intelSource(f.owner, 9601, "Nguồn")
	if _, err := f.svc.SetIntelReader(ctx, me, pc, ""); err != nil {
		t.Fatal(err)
	}
	report := func(seen *int64, state string) {
		t.Helper()
		if _, err := f.svc.ReportIntelSources(ctx, me, pc, []IntelSourceUpdate{{ChatID: 9601, SeenSeq: seen, State: state}}); err != nil {
			t.Fatal(err)
		}
	}
	at := func() *int64 {
		t.Helper()
		list, err := f.svc.IntelSources(ctx, me)
		if err != nil {
			t.Fatal(err)
		}
		return list.Sources[0].SeenSeq
	}
	report(seq(40), IntelSourceOK)
	report(seq(12), IntelSourceOK)
	if s := at(); s == nil || *s != 40 {
		t.Fatalf("went back to %v", s)
	}
	report(nil, IntelSourceHidden)
	if s := at(); s == nil || *s != 40 {
		t.Fatalf("a report without a position cleared it: %v", s)
	}
	report(seq(55), IntelSourceOK)
	if s := at(); s == nil || *s != 55 {
		t.Fatalf("did not move on: %v", s)
	}
	// Off and on again: read afresh from the newest message.
	if _, err := f.svc.SetIntelSource(ctx, me, IntelSourceInput{ChatID: 9601}, false, ""); err != nil {
		t.Fatal(err)
	}
	f.intelSource(f.owner, 9601, "Nguồn")
	if s := at(); s != nil {
		t.Fatalf("turned on again at %v", *s)
	}
}

// A reader removed from the account reads and reports nothing.
func TestIntelReaderRemovedMachineStops(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	pc := f.machine(f.owner, "pc", 1)
	f.joinChat(9701, f.owner)
	f.intelSource(f.owner, 9701, "Nguồn")
	if _, err := f.svc.SetIntelReader(ctx, me, pc, ""); err != nil {
		t.Fatal(err)
	}
	f.exec(`UPDATE machines SET revoked_at = now() WHERE id = $1`, pc)
	reading, err := f.svc.IntelSourcesForReader(ctx, me, pc)
	if err != nil || reading.Reader || len(reading.Sources) != 0 {
		t.Fatalf("a removed machine reads %+v %v", reading, err)
	}
	_, err = f.svc.ReportIntelSources(ctx, me, pc, []IntelSourceUpdate{{ChatID: 9701, SeenSeq: seq(3), State: IntelSourceOK}})
	isErr(t, err, ErrIntelNotReader, "a removed machine reports")
}

// Once the owner managed the list on the server (or one machine handed its
// list over), an old local list never comes back, even after every source
// was turned off, and no machine is chosen by it.
func TestIntelSourcesImportAfterOwnerChose(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	pc := f.machine(f.owner, "pc", 1)
	f.joinChat(9801, f.owner)
	f.intelSource(f.owner, 9801, "Nguồn")
	if _, err := f.svc.SetIntelSource(ctx, me, IntelSourceInput{ChatID: 9801}, false, ""); err != nil {
		t.Fatal(err)
	}
	res, err := f.svc.ImportIntelSources(ctx, me, IntelImport{MachineID: pc, HasAI: true, Sources: []IntelImportSource{{ChatID: 9801, Title: "Cũ", App: "telegram"}}}, "")
	if err != nil || !res.Already || res.Imported != 0 || res.ReaderSet {
		t.Fatalf("import after the owner turned it off %+v %v", res, err)
	}
	list, _ := f.svc.IntelSources(ctx, me)
	if len(list.Sources) != 0 || list.Reader != nil {
		t.Fatalf("revived %+v", list)
	}

	// One machine handed its list over; the owner then turned it all off and
	// chose no machine: a second machine's old list stays out.
	g := open(t)
	gme := Viewer{g.owner}
	gpc, gmac := g.machine(g.owner, "pc", 1), g.machine(g.owner, "mac", 2)
	g.joinChat(9802, g.owner)
	if res, err := g.svc.ImportIntelSources(ctx, gme, IntelImport{MachineID: gpc, HasAI: true, Sources: []IntelImportSource{{ChatID: 9802, Title: "N", App: "telegram"}}}, ""); err != nil || res.Imported != 1 {
		t.Fatalf("first import %+v %v", res, err)
	}
	if _, err := g.svc.SetIntelSource(ctx, gme, IntelSourceInput{ChatID: 9802}, false, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := g.svc.SetIntelReader(ctx, gme, 0, ""); err != nil {
		t.Fatal(err)
	}
	res, err = g.svc.ImportIntelSources(ctx, gme, IntelImport{MachineID: gmac, HasAI: true, Sources: []IntelImportSource{{ChatID: 9802, Title: "N", App: "telegram"}}}, "")
	if err != nil || !res.Already || res.ReaderSet {
		t.Fatalf("second machine %+v %v", res, err)
	}
	if list, _ := g.svc.IntelSources(ctx, gme); len(list.Sources) != 0 || list.Reader != nil {
		t.Fatalf("revived %+v", list)
	}
}
