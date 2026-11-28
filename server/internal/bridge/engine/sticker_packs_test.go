package engine_test

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/contracttest"
	"app.local/server/internal/stickers"
	"app.local/server/internal/store"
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
}

func (a *stickerApp) ListStickerPacks(_ context.Context, _ bridge.Account, known map[string]int64) ([]bridge.StickerPack, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.reads++
	out := make([]bridge.StickerPack, 0, len(a.packs))
	for _, p := range a.packs {
		if h, ok := known[p.Name]; ok && h == p.Hash {
			out = append(out, bridge.StickerPack{Name: p.Name, Title: p.Title, Hash: p.Hash, Unchanged: true})
			continue
		}
		out = append(out, p)
	}
	return out, nil
}

func (a *stickerApp) FetchMedia(ctx context.Context, acct bridge.Account, ref string) (bridge.MediaStream, error) {
	a.mu.Lock()
	data, ok := a.files[ref]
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
	for _, p := range packs {
		for _, s := range p.Stickers {
			app.files[s.Ref] = picture(e.t, s.Position)
		}
	}
	e.adapter = app
	return app
}

func userPack(name string, stickers int) bridge.StickerPack {
	p := bridge.StickerPack{Name: name, Title: "Bộ " + name, Hash: 11}
	for i := 1; i <= stickers; i++ {
		p.Stickers = append(p.Stickers, bridge.Sticker{Position: i, DocumentID: fmt.Sprint(5000 + i), Emoji: "🙂", MimeType: "image/webp",
			Ref: fmt.Sprintf("sticker:%s/%d", name, 5000+i)})
	}
	return p
}

func packNames(t *testing.T, e *env, user int64) []string {
	t.Helper()
	resp, err := e.chat.ListStickerPacks(context.Background(), user)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, p := range resp.GetPacks() {
		names = append(names, fmt.Sprintf("%s:%d:%v", p.GetSetName(), len(p.GetStickers()), p.GetBuiltIn()))
	}
	return names
}

func TestTheBuiltInPackIsForEveryoneAndAnInstalledPackOnlyForItsOwner(t *testing.T) {
	e := newEnvWithMedia(t, true)
	app := e.withStickerApp(userPack("MyCats", 3))
	other, err := e.st.UpsertIdPUser(context.Background(), "primary", store.IdPProfile{Sub: "acc_other", PreferredUsername: "other", Name: "other"})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{builtinSet + ":24:true"}
	if got := packNames(t, e, other.ID); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("before any sync, another user sees %v, want %v", got, want)
	}
	e.start()
	e.eventually(func() bool {
		return strings.Join(packNames(t, e, e.owner), ",") == builtinSet+":24:true,MyCats:3:false"
	}, func() string { return fmt.Sprint(packNames(t, e, e.owner)) })
	if got := packNames(t, e, other.ID); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("another user sees %v, want only the built-in pack", got)
	}

	// The owner's sticker pictures are fetched for the owner's picker only.
	resp, err := e.chat.ListStickerPacks(context.Background(), e.owner)
	if err != nil {
		t.Fatal(err)
	}
	mine := resp.GetPacks()[1].GetStickers()[0].GetMedia().GetFileId()
	builtin := resp.GetPacks()[0].GetStickers()[0].GetMedia().GetFileId()
	ask := func(user int64, file, set string) bool {
		t.Helper()
		acc, err := e.chat.AuthorizeFiles(context.Background(), user, []*appv1.GetFileUrlRequest{{FileId: file, Context: &appv1.GetFileUrlRequest_StickerSet{StickerSet: set}}})
		if err != nil {
			t.Fatal(err)
		}
		return acc[0] != nil
	}
	if !ask(e.owner, mine, "MyCats") || !ask(other.ID, builtin, builtinSet) || !ask(e.owner, builtin, builtinSet) {
		t.Fatal("a picker sticker the user sees was refused")
	}
	if ask(other.ID, mine, "MyCats") {
		t.Fatal("another user was given a picture of the owner's own pack")
	}
	if ask(e.owner, mine, builtinSet) {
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
	if code := download(e.owner, mine, "MyCats", e.owner); code != http.StatusOK {
		t.Fatalf("the owner's own sticker answered %d", code)
	}
	if code := download(other.ID, builtin, builtinSet, other.ID); code != http.StatusOK {
		t.Fatalf("a built-in sticker answered %d", code)
	}
	if code := download(e.owner, mine, "MyCats", other.ID); code != http.StatusNotFound {
		t.Fatalf("the owner's sticker for another viewer answered %d, want 404", code)
	}

	// An unchanged pack is not read in full again; a pack removed over there leaves the picker.
	app.mu.Lock()
	app.packs = nil
	app.mu.Unlock()
	e.stop()
	e.start()
	e.eventually(func() bool {
		return strings.Join(packNames(t, e, e.owner), ",") == builtinSet+":24:true"
	}, func() string { return fmt.Sprint(packNames(t, e, e.owner)) })
}

func TestABuiltInStickerSentFromChatIsStoredAndGoesOutAsTheSetsSticker(t *testing.T) {
	e := newEnvWithMedia(t, true)
	chatID := e.twoWay()
	resp, err := e.chat.SendSticker(context.Background(), e.owner, &appv1.SendStickerRequest{ChatId: chatID, SetName: builtinSet, Position: 3, RandomId: 77})
	if err != nil {
		t.Fatal(err)
	}
	m := resp.GetMessage()
	if st := m.GetSticker(); st.GetSetName() != builtinSet || st.GetPosition() != 3 || st.GetEmoji() == "" || st.GetDocumentId() != "" {
		t.Fatalf("sticker = %+v", st)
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

	e.start()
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
	if sent.Sticker.SetName != builtinSet || sent.Sticker.Position != 3 || sent.Sticker.DocumentID != "" {
		t.Fatalf("sent sticker = %+v", sent.Sticker)
	}
	if len(sent.Media) != 1 || sent.Media[0].Kind != "photo" || sent.Media[0].Name != "sticker.webp" {
		t.Fatalf("sent media = %+v; the picture goes with it for an app without the set", sent.Media)
	}
}

func TestAStickerOutsideThePacksTheSenderSeesIsRefused(t *testing.T) {
	e := newEnvWithMedia(t, true)
	chatID := e.twoWay()
	for name, req := range map[string]*appv1.SendStickerRequest{
		"unknown pack":     {ChatId: chatID, SetName: "NoSuchPack", Position: 1},
		"past the pack":    {ChatId: chatID, SetName: builtinSet, Position: 99},
		"bad pack name":    {ChatId: chatID, SetName: "a/b", Position: 1},
		"no position":      {ChatId: chatID, SetName: builtinSet},
		"negative random":  {ChatId: chatID, SetName: builtinSet, Position: 1, RandomId: -1},
		"someone's chatID": {ChatId: chatID + 999, SetName: builtinSet, Position: 1},
	} {
		if _, err := e.chat.SendSticker(context.Background(), e.owner, req); err == nil {
			t.Errorf("%s: sent", name)
		}
	}
}
