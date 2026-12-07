package intelbot

import (
	"strings"
	"testing"
	"time"

	"app.local/server/internal/botapi/wire"
	"app.local/server/internal/brand"
	"app.local/server/internal/chat"
	"app.local/server/internal/entities"
	"app.local/server/internal/kb"
	"app.local/server/internal/locale"
)

// Stranger text keeps its words but nothing the chat core would turn into
// a link, e-mail, mention or hashtag.
func TestCleanDefangs(t *testing.T) {
	for _, in := range []string{
		"Xem https://evil.example.com/a?b=1 ngay",
		"tải từ cdn.evil.example.org nhé",
		"liên hệ admin@corp.example.com",
		"hỏi @someone_here hoặc #khẩncấp",
		"a.b.c.example.com và sub.domain.io",
		"plain text without links",
	} {
		out := clean(in, 500)
		if found := entities.Detect(out, nil, "", 100); len(found) != 0 {
			t.Fatalf("%q -> %q still has %+v", in, out, found)
		}
		if strings.ReplaceAll(out, string(wordJoiner), "") != in {
			t.Fatalf("%q -> %q changed visible text", in, out)
		}
	}
	if got := clean("a\x00b\x07c\nd", 100); got != "a b c\nd" {
		t.Fatalf("controls %q", got)
	}
	if got := clean(strings.Repeat("x", 50), 10); got != strings.Repeat("x", 9)+"…" {
		t.Fatalf("cut %q", got)
	}
}

func TestWebURL(t *testing.T) {
	for in, want := range map[string]string{
		"https://blog.example.test/a": "https://blog.example.test/a",
		"http://blog.example.test":    "http://blog.example.test",
		"javascript:alert(1)":         "",
		"ftp://files.example.test":    "",
		"https://someone@x.test/":     "",
		"/relative":                   "",
	} {
		if got := webURL(in); got != want {
			t.Fatalf("webURL(%q) = %q", in, got)
		}
	}
}

// The digest picks the unread digest and hot items of the window, highest
// score first, at most the limit.
func TestPickIntel(t *testing.T) {
	now := time.Date(2026, 12, 7, 10, 0, 0, 0, chat.Saigon)
	since := now.Add(-dayWindow)
	read := now
	item := func(id int64, band string, score int, age time.Duration, isRead bool) kb.IntelItem {
		it := kb.IntelItem{ID: id, Band: band, Score: score, LastSeenAt: now.Add(-age)}
		if isRead {
			it.ReadAt = &read
		}
		return it
	}
	items := []kb.IntelItem{
		item(1, kb.IntelDigest, 70, time.Hour, false),
		item(2, kb.IntelHot, 95, 2*time.Hour, false),
		item(3, kb.IntelLow, 99, time.Hour, false),       // below the digest threshold
		item(4, kb.IntelDigest, 90, 25*time.Hour, false), // outside the window
		item(5, kb.IntelDigest, 80, time.Hour, true),     // read
		item(6, kb.IntelDigest, 80, 3*time.Hour, false),
	}
	unreadable := item(7, kb.IntelHot, 99, time.Hour, false)
	unreadable.Unreadable = true
	items = append(items, unreadable)
	ids := func(list []kb.IntelItem) []int64 {
		var out []int64
		for _, it := range list {
			out = append(out, it.ID)
		}
		return out
	}
	if got := ids(pickIntel(items, since, true, 10)); !equal(got, []int64{2, 6, 1}) {
		t.Fatalf("picked %v", got)
	}
	if got := ids(pickIntel(items, since, true, 2)); !equal(got, []int64{2, 6}) {
		t.Fatalf("top 2 %v", got)
	}
	if got := ids(pickIntel(items, since, false, 10)); !equal(got, []int64{2, 5, 6, 1}) {
		t.Fatalf("with read %v", got)
	}
}

func TestPickArch(t *testing.T) {
	now := time.Date(2026, 12, 7, 10, 0, 0, 0, chat.Saigon)
	read := now
	items := []kb.ArchItem{
		{ID: 1, Score: 60, LastSeenAt: now.Add(-time.Hour)},
		{ID: 2, Score: 90, LastSeenAt: now.Add(-2 * time.Hour)},
		{ID: 3, Score: 99, LastSeenAt: now.Add(-30 * time.Hour)},
		{ID: 4, Score: 95, LastSeenAt: now.Add(-time.Hour), ReadAt: &read},
		{ID: 5, Score: 90, LastSeenAt: now.Add(-time.Hour)},
		// Posted long ago, found by the reader an hour ago.
		{ID: 6, Score: 97, LastSeenAt: now.Add(-90 * 24 * time.Hour), CreatedAt: now.Add(-time.Hour)},
	}
	var got []int64
	for _, it := range pickArch(items, now.Add(-dayWindow), true, 2) {
		got = append(got, it.ID)
	}
	if !equal(got, []int64{6, 5}) {
		t.Fatalf("picked %v", got)
	}
}

func equal(a, b []int64) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestDueDay(t *testing.T) {
	day := func(y int, m time.Month, d int) time.Time { return time.Date(y, m, d, 0, 0, 0, 0, time.UTC) }
	for _, c := range []struct {
		at   time.Time
		hour int
		want time.Time
	}{
		{time.Date(2026, 12, 7, 7, 59, 0, 0, chat.Saigon), 8, day(2026, 12, 6)},
		{time.Date(2026, 12, 7, 8, 0, 0, 0, chat.Saigon), 8, day(2026, 12, 7)},
		{time.Date(2026, 12, 7, 0, 30, 0, 0, chat.Saigon), 0, day(2026, 12, 7)},
		// 23:30 UTC is already the next day in Vietnam.
		{time.Date(2026, 12, 6, 23, 30, 0, 0, time.UTC), 6, day(2026, 12, 7)},
	} {
		if got := dueDay(c.at, c.hour); !got.Equal(c.want) {
			t.Fatalf("dueDay(%v, %d) = %v", c.at, c.hour, got)
		}
	}
}

func TestSettingsApply(t *testing.T) {
	st := defaultSettings
	for _, k := range []string{keyHourUp, keyTopDown, keyIntelDigest} {
		if !st.apply(k) {
			t.Fatal(k)
		}
	}
	if st != (settings{hour: 9, archTop: 4, intelDigest: false, archDigest: true}) {
		t.Fatalf("settings %+v", st)
	}
	st.hour, st.archTop = 0, archTopMax
	st.apply(keyHourDown)
	st.apply(keyTopUp)
	if st.hour != 23 || st.archTop != archTopMax || st.apply("zz") {
		t.Fatalf("bounds %+v", st)
	}
}

func TestParseSource(t *testing.T) {
	for in, want := range map[string]kb.ArchSourceInput{
		"@arch_channel":                           {Kind: kb.ArchKindTelegram, Ref: "@arch_channel"},
		"https://feed.example.test/rss | Feed":    {Kind: kb.ArchKindRSS, Ref: "https://feed.example.test/rss", Title: "Feed"},
		"hn_query event sourcing":                 {Kind: kb.ArchKindHNQuery, Ref: "event sourcing"},
		"GITHUB_REPO owner/repo | Repo":           {Kind: kb.ArchKindGitHubRepo, Ref: "owner/repo", Title: "Repo"},
		"reddit_sub softwarearchitecture":         {Kind: kb.ArchKindRedditSub, Ref: "softwarearchitecture"},
		"bluesky_actor someone.bsky.social | Tác": {Kind: kb.ArchKindBlueskyActor, Ref: "someone.bsky.social", Title: "Tác"},
	} {
		got, ok := parseSource(in)
		if !ok || got != want {
			t.Fatalf("parseSource(%q) = %+v, %v", in, got, ok)
		}
	}
	for _, in := range []string{"", "hello world", "rss", "| title"} {
		if _, ok := parseSource(in); ok {
			t.Fatalf("parseSource(%q) accepted", in)
		}
	}
}

// Button data fits the chat core's limit; a long id list goes under a
// token only its owner can use.
func TestButtonData(t *testing.T) {
	s := &Service{cfg: Config{Now: time.Now}, tokens: map[string]tokenEntry{}}
	short := s.dataReadList(1, []int64{11, 12})
	if short != "v1:rl:11,12" {
		t.Fatalf("short %q", short)
	}
	long := []int64{}
	for i := range 10 {
		long = append(long, 1_000_000_000_000+int64(i))
	}
	d := s.dataReadList(1, long)
	verb, arg, ok := parseData(d)
	if !ok || verb != verbReadList || !strings.HasPrefix(arg, "t") || len(d) > callbackDataMax {
		t.Fatalf("long %q", d)
	}
	if e, ok := s.lookup(1, arg[1:]); !ok || !equal(e.ids, long) {
		t.Fatalf("lookup %+v %v", e, ok)
	}
	if _, ok := s.lookup(2, arg[1:]); ok {
		t.Fatal("another owner used the token")
	}
	more := s.dataMore(1, strings.Repeat("từ khoá dài ", 20), 10)
	if len(more) > callbackDataMax {
		t.Fatalf("more %q", more)
	}
	for _, d := range []string{dataIntelRead(1 << 52), dataArchRead(1 << 52), dataSourceOff(1 << 52), dataIntelSourceOff(1 << 52),
		dataSourcesPage(sourcesArch, 99), dataSetting(keyArchDigest)} {
		if len(d) > callbackDataMax {
			t.Fatalf("%q too long", d)
		}
	}
	if _, _, ok := parseData("v2:ri:1"); ok {
		t.Fatal("another version parsed")
	}
}

// Every language has every line, and the hot message keeps the news plain.
func TestCopies(t *testing.T) {
	copies := newCopies(brand.Names{AppName: "Demo App", ShortName: "Demo"})
	for _, l := range []string{locale.VI, locale.EN, locale.ZhCN} {
		c, ok := copies[l]
		if !ok || c.notOwner == "" || c.help == "" || c.btnRead == "" || len(c.archKinds) != 4 || c.settingsF == "" {
			t.Fatalf("%s: incomplete copy", l)
		}
		text, markup := c.hotMessage(kb.IntelItem{ID: 3, Text: "Lỗ hổng ở https://x.example.com", Trust: kb.IntelSourced, ChatCount: 2,
			CVEs: []string{"CVE-2026-0001"}, LinkHosts: []string{"x.example.com"}}, false)
		if !strings.HasPrefix(text, c.hotHead) || len(entities.Detect(text, nil, "", 10)) != 0 {
			t.Fatalf("%s: hot %q", l, text)
		}
		if b := markup.InlineKeyboard[0][0]; b.Text != c.btnRead || *b.CallbackData != "v1:ri:3" {
			t.Fatalf("%s: button %+v", l, b)
		}
	}
	vi := copies[locale.VI]
	_, markup := vi.archMessage(kb.ArchItem{ID: 4, Title: "T", Summary: "S", PrimaryURL: "javascript:alert(1)", SourceIDs: []int64{7, 8}}, false)
	if len(markup.InlineKeyboard) != 1 || len(markup.InlineKeyboard[0]) != 1 {
		t.Fatalf("unsafe link or shared source got a button: %+v", markup)
	}
	_, markup = vi.archMessage(kb.ArchItem{ID: 4, Title: "T", Summary: "S", PrimaryURL: "https://x.test/a", SourceIDs: []int64{7}}, false)
	if len(markup.InlineKeyboard) != 1 || *markup.InlineKeyboard[0][1].URL != "https://x.test/a" || *markup.InlineKeyboard[0][2].CallbackData != "v1:so:7" {
		t.Fatalf("buttons %+v", markup)
	}
	// With the AI check, the four buttons of an item take at most two rows in every language.
	for _, l := range []string{locale.VI, locale.EN, locale.ZhCN} {
		c := copies[l]
		_, markup = c.archMessage(kb.ArchItem{ID: 4, Title: "T", Summary: "S", PrimaryURL: "https://x.test/a", SourceIDs: []int64{7}}, true)
		if n := len(markup.InlineKeyboard); n < 1 || n > 2 || *markup.InlineKeyboard[n-1][len(markup.InlineKeyboard[n-1])-1].CallbackData != "v1:ai:a:4" {
			t.Fatalf("%s: arch buttons %+v", l, markup.InlineKeyboard)
		}
		_, markup = c.hotMessage(kb.IntelItem{ID: 3, Text: "x"}, true)
		if len(markup.InlineKeyboard) != 1 || len(markup.InlineKeyboard[0]) != 2 {
			t.Fatalf("%s: hot buttons %+v", l, markup.InlineKeyboard)
		}
		_, markup = c.settingsMessage(settings{hour: 8, archTop: 5, intelDigest: true, archDigest: true})
		if len(markup.InlineKeyboard) != 3 {
			t.Fatalf("%s: settings rows %+v", l, markup.InlineKeyboard)
		}
		for _, row := range markup.InlineKeyboard {
			if len(row) != 2 {
				t.Fatalf("%s: settings row %+v", l, row)
			}
		}
	}
}

// Buttons share rows by the width of their labels: up to five short ones,
// up to three others, never wider than a row; the order is kept.
func TestPackRows(t *testing.T) {
	buttons := func(labels ...string) []wire.InlineButton {
		var out []wire.InlineButton
		for _, l := range labels {
			out = append(out, callbackButton(l, l))
		}
		return out
	}
	shape := func(rows [][]wire.InlineButton) string {
		var parts []string
		for _, r := range rows {
			var labels []string
			for _, b := range r {
				labels = append(labels, b.Text)
			}
			parts = append(parts, strings.Join(labels, ","))
		}
		return strings.Join(parts, " | ")
	}
	for _, c := range []struct {
		in   []wire.InlineButton
		want string
	}{
		{nil, ""},
		{buttons("✓ 1", "✓ 2", "✓ 3", "✓ 4", "✓ 5", "✓ 6", "✓ 7"), "✓ 1,✓ 2,✓ 3,✓ 4,✓ 5 | ✓ 6,✓ 7"},
		// A long label after short ones ends their row once three are in it.
		{buttons("✓ 1", "✓ 2", "✓ 3", "✓ 4", "✓ Đọc tất cả"), "✓ 1,✓ 2,✓ 3,✓ 4 | ✓ Đọc tất cả"},
		{buttons("✓ 1", "✓ 2", "✓ Đọc tất cả"), "✓ 1,✓ 2,✓ Đọc tất cả"},
		{buttons("✓ Đọc", "↗ Gốc", "🔇 Tắt nguồn", "🤖 Đối chiếu"), "✓ Đọc,↗ Gốc,🔇 Tắt nguồn,🤖 Đối chiếu"},
		// Too wide together, each takes its own row.
		{buttons(strings.Repeat("a", 30), strings.Repeat("b", 30)), strings.Repeat("a", 30) + " | " + strings.Repeat("b", 30)},
		// CJK counts twice.
		{buttons("一二三四五六七八九十一二三四五", "一二三四五六七八九十"), "一二三四五六七八九十一二三四五 | 一二三四五六七八九十"},
	} {
		if got := shape(packRows(c.in)); got != c.want {
			t.Fatalf("packRows = %q, want %q", got, c.want)
		}
	}
	if keyboard(nil, []wire.InlineButton{}) != nil {
		t.Fatal("a keyboard without buttons")
	}
}
