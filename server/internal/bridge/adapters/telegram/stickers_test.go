package telegram

import (
	"context"
	"errors"
	"testing"

	"app.local/server/internal/bridge"
	"github.com/gotd/td/bin"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
)

// stickerAPI answers the calls of sending a sticker as Telegram would, and
// records what was asked.
type stickerAPI struct {
	set      *tg.MessagesStickerSet
	setErr   error
	sendErr  error
	all      *tg.MessagesAllStickers
	setReads int
	sent     []*tg.MessagesSendMediaRequest
}

func (a *stickerAPI) Invoke(_ context.Context, input bin.Encoder, output bin.Decoder) error {
	var answer bin.Encoder
	switch req := input.(type) {
	case *tg.MessagesGetStickerSetRequest:
		a.setReads++
		if a.setErr != nil {
			return a.setErr
		}
		answer = a.set
	case *tg.MessagesSendMediaRequest:
		a.sent = append(a.sent, req)
		if a.sendErr != nil {
			return a.sendErr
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

func stickerDoc(id int64, mime string) *tg.Document {
	return &tg.Document{ID: id, AccessHash: id * 10, FileReference: []byte{1}, MimeType: mime, Size: 1000,
		Thumbs: []tg.PhotoSizeClass{}, VideoThumbs: []tg.VideoSizeClass{}, Attributes: []tg.DocumentAttributeClass{}}
}

func testSet() *tg.MessagesStickerSet {
	return &tg.MessagesStickerSet{
		Set:      tg.StickerSet{ID: 1, AccessHash: 2, Title: "Pack", ShortName: "Pack_one", Thumbs: []tg.PhotoSizeClass{}},
		Packs:    []tg.StickerPack{{Emoticon: "👋", Documents: []int64{9001}}, {Emoticon: "👍", Documents: []int64{9002}}},
		Keywords: []tg.StickerKeyword{},
		Documents: []tg.DocumentClass{
			stickerDoc(9001, "image/webp"), stickerDoc(9002, "video/webm"), stickerDoc(9003, tgsMime),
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
	packs, err := c.listStickerPacks(context.Background(), tg.NewClient(api), map[string]int64{"Pack_two": 44})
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
