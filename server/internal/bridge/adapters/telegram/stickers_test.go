package telegram

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"app.local/server/internal/bridge"
	"github.com/gotd/td/bin"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
)

// stickerAPI answers the calls of sending a sticker as Telegram would, and
// records what was asked.
type stickerAPI struct {
	set *tg.MessagesStickerSet
	// byID answers a read of a set by its id (the listing); set otherwise.
	byID     map[int64]*tg.MessagesStickerSet
	setErr   error
	setErrs  []error // one per read, before setErr
	sendErr  error
	sendErrs []error // one per send, before sendErr
	all      *tg.MessagesAllStickers
	setReads int
	sent     []*tg.MessagesSendMediaRequest
}

func next(script *[]error, fallback error) error {
	if len(*script) > 0 {
		err := (*script)[0]
		*script = (*script)[1:]
		return err
	}
	return fallback
}

func (a *stickerAPI) Invoke(_ context.Context, input bin.Encoder, output bin.Decoder) error {
	var answer bin.Encoder
	switch req := input.(type) {
	case *tg.MessagesGetStickerSetRequest:
		a.setReads++
		if err := next(&a.setErrs, a.setErr); err != nil {
			return err
		}
		answer = a.set
		if in, ok := req.Stickerset.(*tg.InputStickerSetID); ok && a.byID != nil {
			answer = a.byID[in.ID]
		}
	case *tg.MessagesSendMediaRequest:
		a.sent = append(a.sent, req)
		if err := next(&a.sendErrs, a.sendErr); err != nil {
			return err
		}
		answer = &tg.UpdateShortSentMessage{ID: 501, Date: 1700000000}
	case *tg.MessagesGetAllStickersRequest:
		answer = a.all
	default:
		return errors.New("unexpected call")
	}
	var b bin.Buffer
	if err := answer.Encode(&b); err != nil {
		return err
	}
	return output.Decode(&b)
}

func stickerDoc(id int64, mime, alt string) *tg.Document {
	return &tg.Document{ID: id, AccessHash: id * 10, FileReference: []byte{1}, MimeType: mime, Size: 1000,
		Thumbs: []tg.PhotoSizeClass{}, VideoThumbs: []tg.VideoSizeClass{},
		Attributes: []tg.DocumentAttributeClass{&tg.DocumentAttributeSticker{Alt: alt, Stickerset: &tg.InputStickerSetEmpty{}}}}
}

func testSet() *tg.MessagesStickerSet {
	return &tg.MessagesStickerSet{
		Set:      tg.StickerSet{ID: 1, AccessHash: 2, Title: "Pack", ShortName: "Pack_one", Thumbs: []tg.PhotoSizeClass{}},
		Packs:    []tg.StickerPack{{Emoticon: "👋", Documents: []int64{9001}}, {Emoticon: "👍", Documents: []int64{9002}}},
		Keywords: []tg.StickerKeyword{},
		Documents: []tg.DocumentClass{
			stickerDoc(9001, "image/webp", "👋"), stickerDoc(9002, "video/webm", "👍"), stickerDoc(9003, tgsMime, "😀"),
		},
	}
}

func outSticker(st bridge.OutSticker) bridge.OutMessage {
	return bridge.OutMessage{Conversation: "user:1", RandomID: 42, Sticker: &st, Media: []bridge.OutMedia{{Kind: "photo", Name: "sticker.webp"}}}
}

func sendWithFallback(t *testing.T, api *stickerAPI, m bridge.OutMessage) (pictures int, err error) {
	t.Helper()
	c := &conn{}
	_, randoms, err := c.sendStickerOrPicture(context.Background(), tg.NewClient(api), &tg.InputPeerSelf{}, m, nil,
		func() (tg.UpdatesClass, []int64, error) {
			pictures++
			return &tg.UpdateShortSentMessage{ID: 600}, []int64{m.RandomID}, nil
		})
	if err == nil && (len(randoms) != 1 || randoms[0] != m.RandomID) {
		t.Fatalf("random ids = %v, want the message's", randoms)
	}
	return pictures, err
}

func TestAStickerGoesOutAsTheSetsDocumentAtItsPosition(t *testing.T) {
	api := &stickerAPI{set: testSet()}
	pictures, err := sendWithFallback(t, api, outSticker(bridge.OutSticker{SetName: "Pack_one", Position: 2}))
	if err != nil || pictures != 0 {
		t.Fatalf("err = %v, pictures = %d; want the sticker itself", err, pictures)
	}
	if len(api.sent) != 1 {
		t.Fatalf("%d sends", len(api.sent))
	}
	doc, ok := api.sent[0].Media.(*tg.InputMediaDocument)
	if !ok {
		t.Fatalf("media = %T, want InputMediaDocument", api.sent[0].Media)
	}
	in, ok := doc.ID.(*tg.InputDocument)
	if !ok || in.ID != 9002 || in.AccessHash != 90020 {
		t.Fatalf("document = %+v, want the second of the set", doc.ID)
	}
	if api.sent[0].RandomID != 42 {
		t.Fatalf("random id = %d", api.sent[0].RandomID)
	}
}

func TestAStickerKnownByItsDocumentIsFoundByIDAndTheSetIsCached(t *testing.T) {
	api := &stickerAPI{set: testSet()}
	c := &conn{}
	for range 2 {
		_, _, err := c.sendStickerOrPicture(context.Background(), tg.NewClient(api), &tg.InputPeerSelf{},
			outSticker(bridge.OutSticker{SetName: "Pack_one", DocumentID: "9001", Position: 7}), nil,
			func() (tg.UpdatesClass, []int64, error) { t.Fatal("fell back to the picture"); return nil, nil, nil })
		if err != nil {
			t.Fatal(err)
		}
	}
	if in := api.sent[1].Media.(*tg.InputMediaDocument).ID.(*tg.InputDocument); in.ID != 9001 {
		t.Fatalf("document %d, want 9001 by id whatever the position", in.ID)
	}
	if api.setReads != 1 {
		t.Fatalf("the set was read %d times, want once (cached)", api.setReads)
	}
}

func TestAStickerThatCannotGoOutFallsBackToThePicture(t *testing.T) {
	cases := map[string]*stickerAPI{
		"unknown set":          {setErr: tgerr.New(400, "STICKERSET_INVALID")},
		"not in the set":       {set: testSet()},
		"sticker refused":      {set: testSet(), sendErr: tgerr.New(403, "CHAT_SEND_STICKERS_FORBIDDEN")},
		"stale file reference": {set: testSet(), sendErr: tgerr.New(400, "FILE_REFERENCE_EXPIRED")},
	}
	for name, api := range cases {
		pos := 1
		if name == "not in the set" {
			pos = 9
		}
		pictures, err := sendWithFallback(t, api, outSticker(bridge.OutSticker{SetName: "Pack_one", Position: pos}))
		if err != nil || pictures != 1 {
			t.Errorf("%s: err = %v, pictures = %d; want the picture sent once", name, err, pictures)
		}
	}
}

func TestAWaitOrALostSessionIsNotTurnedIntoAPicture(t *testing.T) {
	for _, sendErr := range []error{tgerr.New(420, "FLOOD_WAIT_9"), tgerr.New(401, "AUTH_KEY_UNREGISTERED")} {
		api := &stickerAPI{set: testSet(), sendErr: sendErr}
		pictures, err := sendWithFallback(t, api, outSticker(bridge.OutSticker{SetName: "Pack_one", Position: 1}))
		if err == nil || pictures != 0 {
			t.Fatalf("%v: err = %v, pictures = %d; want the error back and no picture", sendErr, err, pictures)
		}
	}
	api := &stickerAPI{setErr: tgerr.New(420, "FLOOD_WAIT_9")}
	if pictures, err := sendWithFallback(t, api, outSticker(bridge.OutSticker{SetName: "Pack_one", Position: 1})); err == nil || pictures != 0 {
		t.Fatalf("a wait reading the set: err = %v, pictures = %d", err, pictures)
	}
}

func TestInstalledPacksListStillAndVideoStickersAndSkipWhatIsUnchanged(t *testing.T) {
	set := testSet()
	api := &stickerAPI{set: set, all: &tg.MessagesAllStickers{Hash: 1, Sets: []tg.StickerSet{
		{ID: 1, AccessHash: 2, Title: "Pack", ShortName: "Pack_one", Hash: 33, Thumbs: []tg.PhotoSizeClass{}},
		{ID: 3, AccessHash: 4, Title: "Old", ShortName: "Pack_two", Hash: 44, Thumbs: []tg.PhotoSizeClass{}},
		{ID: 5, AccessHash: 6, Title: "Masks", ShortName: "Pack_masks", Masks: true, Thumbs: []tg.PhotoSizeClass{}},
		{ID: 7, AccessHash: 8, Title: "Emoji", ShortName: "Pack_emoji", Emojis: true, Thumbs: []tg.PhotoSizeClass{}},
		{ID: 9, AccessHash: 10, Title: "Archived", ShortName: "Pack_arch", Archived: true, Thumbs: []tg.PhotoSizeClass{}},
	}}}
	c := &conn{}
	packs, err := c.listStickerPacks(context.Background(), tg.NewClient(api), map[string]int64{"Pack_two": 44}, 50)
	if err != nil {
		t.Fatal(err)
	}
	if len(packs) != 2 || packs[0].Name != "Pack_one" || packs[1].Name != "Pack_two" || !packs[1].Unchanged || packs[0].Unchanged {
		t.Fatalf("packs = %+v", packs)
	}
	if api.setReads != 1 {
		t.Fatalf("%d sets read, want only the changed one", api.setReads)
	}
	got := packs[0].Stickers
	if len(got) != 2 || got[0].Position != 1 || got[0].Emoji != "👋" || got[0].DocumentID != "9001" || got[0].Ref != "sticker:Pack_one/9001" ||
		got[1].Position != 2 || got[1].MimeType != "video/webm" {
		t.Fatalf("stickers = %+v; want the still and video ones at their positions, no Lottie", got)
	}
	// The set read for the list serves the downloads that follow.
	if _, err := c.stickerSet(context.Background(), tg.NewClient(api), "Pack_one"); err != nil || api.setReads != 1 {
		t.Fatalf("err = %v, reads = %d; want the cached set", err, api.setReads)
	}
}

func TestABuiltInStickerFoundByPositionGoesOutOnlyWithItsEmoji(t *testing.T) {
	// The built-in pack names a sticker by position and its emoji: the set's own
	// sticker goes out when they agree (the variation selector aside)...
	api := &stickerAPI{set: testSet()}
	pictures, err := sendWithFallback(t, api, outSticker(bridge.OutSticker{SetName: "Pack_one", Position: 2, Emoji: "👍️"}))
	if err != nil || pictures != 0 || len(api.sent) != 1 {
		t.Fatalf("err = %v, pictures = %d, sends = %d; want the sticker", err, pictures, len(api.sent))
	}
	// ...and the picture when the set changed under that position.
	api = &stickerAPI{set: testSet()}
	pictures, err = sendWithFallback(t, api, outSticker(bridge.OutSticker{SetName: "Pack_one", Position: 2, Emoji: "😺"}))
	if err != nil || pictures != 1 || len(api.sent) != 0 {
		t.Fatalf("err = %v, pictures = %d, sends = %d; want the picture and no sticker", err, pictures, len(api.sent))
	}
}

func TestASendTelegramAlreadyTookIsNotSentAgainAsAPicture(t *testing.T) {
	api := &stickerAPI{set: testSet(), sendErr: tgerr.New(500, "RANDOM_ID_DUPLICATE")}
	pictures, err := sendWithFallback(t, api, outSticker(bridge.OutSticker{SetName: "Pack_one", Position: 1}))
	if err == nil || pictures != 0 {
		t.Fatalf("err = %v, pictures = %d; want the error back and no second copy", err, pictures)
	}
}

func TestAStaleFileReferenceReadsTheSetAgainAndRetriesTheSticker(t *testing.T) {
	api := &stickerAPI{set: testSet(), sendErrs: []error{tgerr.New(400, "FILE_REFERENCE_EXPIRED")}}
	pictures, err := sendWithFallback(t, api, outSticker(bridge.OutSticker{SetName: "Pack_one", Position: 1}))
	if err != nil || pictures != 0 {
		t.Fatalf("err = %v, pictures = %d; want the sticker on the second try", err, pictures)
	}
	if len(api.sent) != 2 || api.setReads != 2 {
		t.Fatalf("sends = %d, set reads = %d; want the set read again and one retry", len(api.sent), api.setReads)
	}
	// A second stale reference after the fresh read gives up on the sticker.
	api = &stickerAPI{set: testSet(), sendErr: tgerr.New(400, "FILE_REFERENCE_INVALID")}
	pictures, err = sendWithFallback(t, api, outSticker(bridge.OutSticker{SetName: "Pack_one", Position: 1}))
	if err != nil || pictures != 1 || len(api.sent) != 2 {
		t.Fatalf("err = %v, pictures = %d, sends = %d; want one retry then the picture", err, pictures, len(api.sent))
	}
}

func installed(n int) *tg.MessagesAllStickers {
	all := &tg.MessagesAllStickers{Hash: 1}
	for i := 1; i <= n; i++ {
		all.Sets = append(all.Sets, tg.StickerSet{ID: int64(i), AccessHash: 1, Title: fmt.Sprint("Set ", i), ShortName: fmt.Sprint("Set_", i),
			Hash: 100 + i, Thumbs: []tg.PhotoSizeClass{}})
	}
	return all
}

func setsByID(n int) map[int64]*tg.MessagesStickerSet {
	out := map[int64]*tg.MessagesStickerSet{}
	for i := 1; i <= n; i++ {
		set := testSet()
		set.Set.ID, set.Set.ShortName = int64(i), fmt.Sprint("Set_", i)
		out[int64(i)] = set
	}
	return out
}

func noSetGap(t *testing.T) {
	t.Helper()
	saved := stickerSetGap
	stickerSetGap = 0
	t.Cleanup(func() { stickerSetGap = saved })
}

func TestTheListingStopsAtTheCapOfUsableSets(t *testing.T) {
	noSetGap(t)
	all := installed(5)
	all.Sets[0].Masks = true // not usable: does not count
	api := &stickerAPI{all: all, byID: setsByID(5)}
	packs, err := (&conn{}).listStickerPacks(context.Background(), tg.NewClient(api), nil, 3)
	if err != nil {
		t.Fatal(err)
	}
	if got := names(packs); got != "Set_2:read,Set_3:read,Set_4:read" || api.setReads != 3 {
		t.Fatalf("packs = %s, reads = %d; want the first 3 usable sets read", got, api.setReads)
	}
}

func TestAWaitPartWayKeepsWhatWasReadAndTheKnownSetsNotReadYet(t *testing.T) {
	noSetGap(t)
	api := &stickerAPI{all: installed(4), byID: setsByID(4), setErrs: []error{nil, tgerr.New(420, "FLOOD_WAIT_30")}}
	known := map[string]int64{"Set_3": 1, "Set_4": 104}
	packs, err := (&conn{}).listStickerPacks(context.Background(), tg.NewClient(api), known, 50)
	var wait *bridge.RateLimitError
	if !errors.As(err, &wait) {
		t.Fatalf("err = %v, want the wait", err)
	}
	// Set_1 was read; Set_2 (unknown) hit the wait and is left out; Set_3 (known, changed)
	// and Set_4 (known, unchanged) keep what is stored. Set_3 keeps its old hash, so it is
	// read again next time.
	if got := names(packs); got != "Set_1:read,Set_3:unchanged:1,Set_4:unchanged:104" {
		t.Fatalf("packs = %s", got)
	}
}

func names(packs []bridge.StickerPack) string {
	var out []string
	for _, p := range packs {
		if p.Unchanged {
			out = append(out, fmt.Sprintf("%s:unchanged:%d", p.Name, p.Hash))
		} else {
			out = append(out, p.Name+":read")
		}
	}
	return strings.Join(out, ",")
}
