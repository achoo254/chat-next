package engine_test

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/contracttest"
	"app.local/server/internal/stickers"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
)

// builtinSet is the short name of the built-in pack (internal/stickers).
const builtinSet = "tieude_by_TieuDeStickerBot"

// stickerApp is the fake app with sticker packs installed on the account.
type stickerApp struct {
	*contracttest.Fake
	mu    sync.Mutex
	packs []bridge.StickerPack
	files map[string][]byte
	reads int
	// partial, when set, is answered once (with a short wait) instead of packs.
	partial []bridge.StickerPack
	fetches int
}

func (a *stickerApp) ListStickerPacks(_ context.Context, _ bridge.Account, known map[string]int64, max int) ([]bridge.StickerPack, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.reads++
	if a.partial != nil {
		out := a.partial
		a.partial = nil
		return out, &bridge.RateLimitError{RetryAfter: 20 * time.Millisecond}
	}
	out := make([]bridge.StickerPack, 0, len(a.packs))
	for _, p := range a.packs {
		if len(out) == max {
			break
		}
		if h, ok := known[p.Name]; ok && h == p.Hash {
			out = append(out, bridge.StickerPack{Name: p.Name, Title: p.Title, Hash: p.Hash, Unchanged: true})
			continue
		}
		out = append(out, p)
	}
	return out, nil
}

func (a *stickerApp) setPacks(packs ...bridge.StickerPack) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.packs = packs
}

func (a *stickerApp) counts() (reads, fetches int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.reads, a.fetches
}

func (a *stickerApp) FetchMedia(ctx context.Context, acct bridge.Account, ref string) (bridge.MediaStream, error) {
	a.mu.Lock()
	data, ok := a.files[ref]
	if ok {
		a.fetches++
	}
	a.mu.Unlock()
	if !ok {
		return a.Fake.FetchMedia(ctx, acct, ref)
	}
	return &stickerStream{Reader: bytes.NewReader(data), mime: "image/webp", size: int64(len(data))}, nil
}

type stickerStream struct {
	*bytes.Reader
	mime string
	size int64
}

func (s *stickerStream) Close() error     { return nil }
func (s *stickerStream) MimeType() string { return s.mime }
func (s *stickerStream) Size() int64      { return s.size }

// picture is a real still sticker picture (the media service checks the bytes).
func picture(t *testing.T, position int) []byte {
	t.Helper()
	packs, err := stickers.Builtin()
	if err != nil {
		t.Fatal(err)
	}
	st, ok := packs[0].Sticker(position)
	if !ok {
		t.Fatal("no built-in sticker at", position)
	}
	return st.Picture
}

func (e *env) withStickerApp(packs ...bridge.StickerPack) *stickerApp {
	app := &stickerApp{Fake: e.fake, packs: packs, files: map[string][]byte{}}
	for i := 1; i <= 24; i++ {
		app.files[fmt.Sprintf("sticker:any/%d", 5000+i)] = picture(e.t, i)
	}
	e.adapter = app
	return app
}

func pickerSticker(name string, position, doc int) bridge.Sticker {
	return bridge.Sticker{Position: position, DocumentID: fmt.Sprint(doc), Emoji: "🙂", MimeType: "image/webp", Ref: fmt.Sprintf("sticker:any/%d", doc)}
}

func userPack(name string, stickers int) bridge.StickerPack {
	p := bridge.StickerPack{Name: name, Title: "Bộ " + name, Hash: 11}
	for i := 1; i <= stickers; i++ {
		p.Stickers = append(p.Stickers, pickerSticker(name, i, 5000+i))
	}
	return p
}

// picker is what the user's picker shows, as "set:shown/pending:builtin" per pack.
func picker(t *testing.T, e *env, user int64, open string) []string {
	t.Helper()
	resp, err := e.chat.ListStickerPacks(context.Background(), user, &appv1.ListStickerPacksRequest{OpenSet: open})
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, p := range resp.GetPacks() {
		names = append(names, fmt.Sprintf("%s:%d/%d:%v", p.GetSetName(), len(p.GetStickers()), p.GetPending(), p.GetBuiltIn()))
	}
	return names
}

func (e *env) waitPicker(user int64, open string, want ...string) {
	e.t.Helper()
	if slices.Contains(want, builtinSet+":24/0:true") {
		e.waitBuiltinPack(user)
	}
	e.eventually(func() bool { return strings.Join(picker(e.t, e, user, open), ",") == strings.Join(want, ",") },
		func() string { return fmt.Sprint(picker(e.t, e, user, open)) })
}

// builtinPackWait bounds the wait for the built-in pack. Each test database
// stores its 24 pictures again (decoded and resized), which under -race on a
// busy CI runner takes about as long as eventually's whole deadline.
const builtinPackWait = 60 * time.Second

// waitBuiltinPack waits until the built-in pack is listed for user, so the
// shorter waits that follow measure the engine, not the picture work.
func (e *env) waitBuiltinPack(user int64) {
	e.t.Helper()
	deadline := time.Now().Add(builtinPackWait)
	for time.Now().Before(deadline) {
		if slices.Contains(picker(e.t, e, user, ""), builtinSet+":24/0:true") {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	e.dumpStall()
	e.t.Fatalf("the built-in pack was not stored within %s: %v", builtinPackWait, picker(e.t, e, user, ""))
}

func (e *env) otherUser() int64 {
	e.t.Helper()
	other, err := e.st.UpsertIdPUser(context.Background(), "primary", store.IdPProfile{Sub: "acc_other", PreferredUsername: "other", Name: "other"})
	if err != nil {
		e.t.Fatal(err)
	}
	return other.ID
}

func TestTheBuiltInPackIsForEveryoneAndAnInstalledPackOnlyForItsOwner(t *testing.T) {
	e := newEnvWithMedia(t, true)
	app := e.withStickerApp(userPack("MyCats", 3))
	other := e.otherUser()
	builtin := builtinSet + ":24/0:true"
	e.waitPicker(other, "", builtin) // stored in the background at start
	e.start()

	// The pack is listed once read; no picture is copied before the owner opens it.
	e.waitPicker(e.owner, "", builtin, "MyCats:0/3:false")
	time.Sleep(200 * time.Millisecond) // several turns of the run loop
	if _, fetches := app.counts(); fetches != 0 {
		t.Fatalf("%d pictures copied before the pack was opened", fetches)
	}
	e.waitPicker(e.owner, "MyCats", builtin, "MyCats:3/0:false")
	if got := picker(t, e, other, ""); strings.Join(got, ",") != builtin {
		t.Fatalf("another user sees %v, want only the built-in pack", got)
	}

	resp, err := e.chat.ListStickerPacks(context.Background(), e.owner, &appv1.ListStickerPacksRequest{})
	if err != nil {
		t.Fatal(err)
	}
	if again, err := e.chat.ListStickerPacks(context.Background(), e.owner, &appv1.ListStickerPacksRequest{Version: resp.GetVersion()}); err != nil ||
		!again.GetUnchanged() || len(again.GetPacks()) != 0 {
		t.Fatalf("the same version = %v, %v; want unchanged and no packs", again, err)
	}
	mine := resp.GetPacks()[1].GetStickers()[0].GetMedia()
	builtinFile := resp.GetPacks()[0].GetStickers()[0].GetMedia().GetFileId()
	if len(mine.GetInlineThumb()) != 0 || len(mine.GetSizes()) != 0 {
		t.Fatal("the picker's sticker carries a thumb or renditions it does not use")
	}
	ask := func(user int64, file, set string) bool {
		t.Helper()
		acc, err := e.chat.AuthorizeFiles(context.Background(), user, []*appv1.GetFileUrlRequest{{FileId: file, Context: &appv1.GetFileUrlRequest_StickerSet{StickerSet: set}}})
		if err != nil {
			t.Fatal(err)
		}
		return acc[0] != nil
	}
	if !ask(e.owner, mine.GetFileId(), "MyCats") || !ask(other, builtinFile, builtinSet) || !ask(e.owner, builtinFile, builtinSet) {
		t.Fatal("a picker sticker the user sees was refused")
	}
	if ask(other, mine.GetFileId(), "MyCats") {
		t.Fatal("another user was given a picture of the owner's own pack")
	}
	if ask(e.owner, mine.GetFileId(), builtinSet) {
		t.Fatal("a picture was given under a pack it is not in")
	}
	// The signed URL serves the picture while the pack lists it, to that user only.
	download := func(signer int64, file, set string, viewer int64) int {
		t.Helper()
		acc, err := e.chat.AuthorizeFiles(context.Background(), signer, []*appv1.GetFileUrlRequest{{FileId: file, Context: &appv1.GetFileUrlRequest_StickerSet{StickerSet: set}}})
		if err != nil || acc[0] == nil {
			t.Fatalf("authorize: %v", err)
		}
		u := e.media.SignURL(viewer, *acc[0], appv1.MediaSizeType_MEDIA_SIZE_TYPE_UNSPECIFIED).GetUrl()
		rec := httptest.NewRecorder()
		e.media.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, strings.TrimPrefix(u, "https://media.example.test"), nil))
		return rec.Code
	}
	if code := download(e.owner, mine.GetFileId(), "MyCats", e.owner); code != http.StatusOK {
		t.Fatalf("the owner's own sticker answered %d", code)
	}
	if code := download(other, builtinFile, builtinSet, other); code != http.StatusOK {
		t.Fatalf("a built-in sticker answered %d", code)
	}
	if code := download(e.owner, mine.GetFileId(), "MyCats", other); code != http.StatusNotFound {
		t.Fatalf("the owner's sticker for another viewer answered %d, want 404", code)
	}

	// A restart does not read the packs again before they are due.
	reads, _ := app.counts()
	e.start()
	time.Sleep(200 * time.Millisecond)
	if now, _ := app.counts(); now != reads {
		t.Fatalf("the packs were read again at a restart (%d reads, then %d)", reads, now)
	}

	// Disconnecting keeps the chats but takes the account's packs out of the picker.
	eng := e.start()
	if err := eng.Disconnect(context.Background(), e.owner, e.account, false); err != nil {
		t.Fatal(err)
	}
	if got := picker(t, e, e.owner, ""); strings.Join(got, ",") != builtin {
		t.Fatalf("after disconnecting the owner sees %v", got)
	}
}

// readAgain makes the account's packs due now and restarts the engine.
func (e *env) readAgain() {
	e.t.Helper()
	if _, err := e.st.Pool().Exec(context.Background(), `DELETE FROM sticker_pack_reads WHERE account_id = $1`, e.account); err != nil {
		e.t.Fatal(err)
	}
	e.start()
}

func TestAPackReorderedWithGapsIsStoredAndKeepsThePicturesItStillHas(t *testing.T) {
	e := newEnvWithMedia(t, true)
	app := e.withStickerApp(userPack("MyCats", 3))
	e.start()
	e.waitPicker(e.owner, "MyCats", builtinSet+":24/0:true", "MyCats:3/0:false")
	before := stickerFiles(t, e, "MyCats")

	// 5003 moves to 1, 5001 to 7 (a gap), 5002 leaves, 5009 is new.
	changed := bridge.StickerPack{Name: "MyCats", Title: "Mèo", Hash: 12, Stickers: []bridge.Sticker{
		pickerSticker("MyCats", 1, 5003), pickerSticker("MyCats", 4, 5009), pickerSticker("MyCats", 7, 5001),
	}}
	app.setPacks(changed)
	e.readAgain()
	positions := func() map[string]int32 {
		out := map[string]int32{}
		resp, err := e.chat.ListStickerPacks(context.Background(), e.owner, &appv1.ListStickerPacksRequest{})
		if err != nil {
			t.Fatal(err)
		}
		for _, s := range resp.GetPacks()[1].GetStickers() {
			out[s.GetDocumentId()] = s.GetPosition()
		}
		return out
	}
	e.eventually(func() bool { p := positions(); return p["5003"] == 1 && p["5001"] == 7 && p["5002"] == 0 },
		func() string { return fmt.Sprint(positions()) })
	after := stickerFiles(t, e, "MyCats")
	if after["5003"] != before["5003"] || after["5001"] != before["5001"] || after["5003"] == "" {
		t.Fatalf("pictures before %v, after %v; a sticker that moved must keep its picture", before, after)
	}
	// The run went on: the new sticker is copied once the pack is opened.
	e.waitPicker(e.owner, "MyCats", builtinSet+":24/0:true", "MyCats:3/0:false")
}

func stickerFiles(t *testing.T, e *env, set string) map[string]string {
	t.Helper()
	resp, err := e.chat.ListStickerPacks(context.Background(), e.owner, &appv1.ListStickerPacksRequest{})
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, p := range resp.GetPacks() {
		if p.GetSetName() != set {
			continue
		}
		for _, s := range p.GetStickers() {
			out[s.GetDocumentId()] = s.GetMedia().GetFileId()
		}
	}
	return out
}

func TestPacksReadBeforeAWaitAreKeptAndTheReadGoesOnAfterIt(t *testing.T) {
	e := newEnvWithMedia(t, true)
	app := e.withStickerApp(userPack("First", 1), userPack("Second", 1))
	app.partial = []bridge.StickerPack{userPack("First", 1)}
	e.start()
	e.waitPicker(e.owner, "", builtinSet+":24/0:true", "First:0/1:false", "Second:0/1:false")
	if reads, _ := app.counts(); reads < 2 {
		t.Fatalf("%d reads, want the read tried again after the wait", reads)
	}
}

func TestABuiltInStickerSentFromChatIsStoredAndGoesOutAsTheSetsSticker(t *testing.T) {
	e := newEnvWithMedia(t, true)
	chatID := e.twoWay()
	reply := e.say(chatID, "chào")
	resp, err := e.chat.SendSticker(context.Background(), e.owner, &appv1.SendStickerRequest{ChatId: chatID, SetName: builtinSet, Position: 3, RandomId: 77, ReplyToSeq: reply})
	if err != nil {
		t.Fatal(err)
	}
	m := resp.GetMessage()
	if st := m.GetSticker(); st.GetSetName() != builtinSet || st.GetPosition() != 3 || st.GetEmoji() == "" || st.GetDocumentId() != "" {
		t.Fatalf("sticker = %+v", st)
	}
	if m.GetReplyToSeq() != reply {
		t.Fatalf("reply_to_seq = %d, want %d", m.GetReplyToSeq(), reply)
	}
	if md := m.GetMedia(); md.GetKind() != appv1.MediaKind_MEDIA_KIND_PHOTO || md.GetFileName() != "sticker.webp" || md.GetMimeType() != "image/webp" {
		t.Fatalf("media = %+v; want the picture as a still sticker", md)
	}
	// The picture is a file of the sender: sending it again stores nothing new.
	again, err := e.chat.SendSticker(context.Background(), e.owner, &appv1.SendStickerRequest{ChatId: chatID, SetName: builtinSet, Position: 3, RandomId: 78})
	if err != nil {
		t.Fatal(err)
	}
	if again.GetMessage().GetMedia().GetFileId() != m.GetMedia().GetFileId() {
		t.Fatal("the same sticker was stored twice for its sender")
	}
	var owner int64
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT owner_id FROM files WHERE public_id = $1`, m.GetMedia().GetFileId()).Scan(&owner); err != nil {
		t.Fatal(err)
	}
	if owner != e.owner {
		t.Fatalf("the sent picture belongs to %d, want the sender %d", owner, e.owner)
	}

	// The message keeps its sticker in the history.
	hist, err := e.chat.GetHistory(context.Background(), e.owner, &appv1.GetHistoryRequest{ChatId: chatID, Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, h := range hist.GetMessages() {
		if h.GetSeq() == m.GetSeq() {
			found = h.GetSticker().GetSetName() == builtinSet && h.GetSticker().GetPosition() == 3
		}
	}
	if !found {
		t.Fatal("the history lost the message's sticker")
	}

	var sent bridge.OutMessage
	e.eventually(func() bool {
		for _, s := range e.fake.Sent() {
			if s.Sticker != nil {
				sent = s
				return true
			}
		}
		return false
	}, func() string { return fmt.Sprint(e.fake.Sent()) })
	if sent.Sticker.SetName != builtinSet || sent.Sticker.Position != 3 || sent.Sticker.DocumentID != "" || sent.Sticker.Emoji != m.GetSticker().GetEmoji() {
		t.Fatalf("sent sticker = %+v", sent.Sticker)
	}
	if len(sent.Media) != 1 || sent.Media[0].Kind != "photo" || sent.Media[0].Name != "sticker.webp" {
		t.Fatalf("sent media = %+v; the picture goes with it for an app without the set", sent.Media)
	}
}

func TestAStickerOfTheOwnersPackMustStillBeTheDocumentThePickerShowed(t *testing.T) {
	e := newEnvWithMedia(t, true)
	e.withStickerApp(userPack("MyCats", 2))
	chatID := e.twoWay()
	e.waitPicker(e.owner, "MyCats", builtinSet+":24/0:true", "MyCats:2/0:false")
	_, err := e.chat.SendSticker(context.Background(), e.owner, &appv1.SendStickerRequest{ChatId: chatID, SetName: "MyCats", Position: 2, DocumentId: "5001"})
	if connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("a document that is not at that position = %v, want FAILED_PRECONDITION", err)
	}
	resp, err := e.chat.SendSticker(context.Background(), e.owner, &appv1.SendStickerRequest{ChatId: chatID, SetName: "MyCats", Position: 2, DocumentId: "5002"})
	if err != nil {
		t.Fatal(err)
	}
	if st := resp.GetMessage().GetSticker(); st.GetDocumentId() != "5002" || st.GetPosition() != 2 {
		t.Fatalf("sticker = %+v", st)
	}
	other := e.otherUser()
	if _, err := e.chat.SendSticker(context.Background(), other, &appv1.SendStickerRequest{ChatId: chatID, SetName: "MyCats", Position: 2, DocumentId: "5002"}); err == nil {
		t.Fatal("another user sent a sticker of the owner's own pack")
	}
}

func TestAStickerOutsideThePacksTheSenderSeesIsRefused(t *testing.T) {
	e := newEnvWithMedia(t, true)
	chatID := e.twoWay()
	other := e.otherUser()
	for name, c := range map[string]struct {
		user int64
		req  *appv1.SendStickerRequest
	}{
		"unknown pack":             {e.owner, &appv1.SendStickerRequest{ChatId: chatID, SetName: "NoSuchPack", Position: 1}},
		"past the pack":            {e.owner, &appv1.SendStickerRequest{ChatId: chatID, SetName: builtinSet, Position: 99}},
		"bad pack name":            {e.owner, &appv1.SendStickerRequest{ChatId: chatID, SetName: "a/b", Position: 1}},
		"no position":              {e.owner, &appv1.SendStickerRequest{ChatId: chatID, SetName: builtinSet}},
		"negative random":          {e.owner, &appv1.SendStickerRequest{ChatId: chatID, SetName: builtinSet, Position: 1, RandomId: -1}},
		"bad document":             {e.owner, &appv1.SendStickerRequest{ChatId: chatID, SetName: builtinSet, Position: 1, DocumentId: "x1"}},
		"built-in with a document": {e.owner, &appv1.SendStickerRequest{ChatId: chatID, SetName: builtinSet, Position: 1, DocumentId: "1"}},
		"someone else's chat":      {e.owner, &appv1.SendStickerRequest{ChatId: chatID + 999, SetName: builtinSet, Position: 1}},
		"not a member":             {other, &appv1.SendStickerRequest{ChatId: chatID, SetName: builtinSet, Position: 1}},
	} {
		if _, err := e.chat.SendSticker(context.Background(), c.user, c.req); err == nil {
			t.Errorf("%s: sent", name)
		}
	}
	// No picture was copied for a sender who is not in the chat.
	var n int
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT count(*) FROM files WHERE owner_id = $1`, other).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("%d files stored for a sender who is not in the chat", n)
	}
}
