package engine_test

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/png"
	"strings"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/contracttest"
	"app.local/server/internal/bridge/engine"
	"google.golang.org/protobuf/proto"
)

// pngSticker serves one PNG as the file of every sticker, named like Telegram.
type pngSticker struct {
	*contracttest.Fake
	data []byte
}

func (a *pngSticker) Name() string { return "telegram" }

func (a *pngSticker) FetchMedia(context.Context, bridge.Account, string) (bridge.MediaStream, error) {
	return &pngStream{bytes.NewReader(a.data), int64(len(a.data))}, nil
}

type pngStream struct {
	*bytes.Reader
	size int64
}

func (s *pngStream) Close() error     { return nil }
func (s *pngStream) MimeType() string { return "image/png" }
func (s *pngStream) Size() int64      { return s.size }

// A sticker imported as a label (its type was not known then) gets its
// picture when the engine starts again, and the label goes.
func TestStickersImportedAsALabelGetTheirPictureAtTheNextStart(t *testing.T) {
	e := newEnvWithMedia(t, true)
	img := image.NewRGBA(image.Rect(0, 0, 32, 32))
	for x := 0; x < 32; x++ {
		for y := 0; y < 32; y++ {
			img.Set(x, y, color.RGBA{R: 200, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	e.adapter = &pngSticker{Fake: e.fake, data: buf.Bytes()}
	conv := e.group("g1")
	sticker := e.msg("1", lan, "", 0)
	sticker.Media = []bridge.Media{{Kind: "sticker", Ref: "g1/1", MimeType: ""}}
	e.fake.AddHistory("g1", sticker)
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"[Nhãn dán]"})
	e.eventually(func() bool { return e.backfillDone(chatID) }, func() string { return "backfill never finished" })

	e.start()
	e.eventually(func() bool {
		var withFile int
		err := e.st.Pool().QueryRow(context.Background(),
			`SELECT count(*) FROM messages WHERE chat_id = $1 AND text = '' AND media_kind <> 0`, chatID).Scan(&withFile)
		return err == nil && withFile == 1
	}, func() string { return "the sticker never got its picture: " + strings.Join(e.texts(chatID), "|") })
	var edited bool
	if err := e.st.Pool().QueryRow(context.Background(),
		`SELECT edit_date IS NOT NULL FROM messages WHERE chat_id = $1 AND media_kind <> 0`, chatID).Scan(&edited); err != nil || edited {
		t.Fatalf("a restored sticker is marked edited: %v, %v", edited, err)
	}

	// A sticker marked edited by the earlier way of restoring loses the mark at the next start.
	if _, err := e.st.Pool().Exec(context.Background(), `UPDATE messages SET edit_date = now() WHERE chat_id = $1 AND media_kind <> 0`, chatID); err != nil {
		t.Fatal(err)
	}
	e.start()
	e.eventually(func() bool {
		var marked bool
		err := e.st.Pool().QueryRow(context.Background(), `SELECT edit_date IS NOT NULL FROM messages WHERE chat_id = $1 AND media_kind <> 0`, chatID).Scan(&marked)
		return err == nil && !marked
	}, func() string { return "the edit mark of a restored sticker stayed" })
}

// telegramPhotos serves one JPEG as the file of every message, like Telegram.
type telegramPhotos struct {
	*contracttest.Fake
	data []byte
}

func (a *telegramPhotos) Name() string { return "telegram" }

func (a *telegramPhotos) FetchMedia(context.Context, bridge.Account, string) (bridge.MediaStream, error) {
	return &bytesStream{Reader: bytes.NewReader(a.data), size: int64(len(a.data))}, nil
}

// A photo the owner's full storage refused is imported as a label before its
// caption; once files are deleted it gets its picture, and the caption keeps
// its formatting.
func TestAPhotoRefusedByAFullStorageGetsItsPictureOnceThereIsRoom(t *testing.T) {
	t.Cleanup(engine.SetLabelRetryEvery(50 * time.Millisecond)) // first cleanup: runs after the engine stopped
	e := newEnvWithMedia(t, true)
	ctx := context.Background()
	// A file as large as the whole quota: nothing else fits.
	if _, err := e.st.Pool().Exec(ctx, `
		INSERT INTO files (public_id, tenant_id, owner_id, kind, mime_type, size, file_hash, source_hash, object_key)
		VALUES ('AAAAAAAAAAAAAAAAAAAAAA', 'primary', $1, 'document', 'application/pdf', $2, repeat('0', 64), repeat('0', 64), 'full')`,
		e.owner, int64(1)<<30); err != nil {
		t.Fatal(err)
	}
	e.adapter = &telegramPhotos{Fake: e.fake, data: jpegOf(t, color.RGBA{G: 180, A: 255})}
	conv := e.group("g1")
	photo := e.msg("1", lan, "xem này", 0)
	photo.Media = []bridge.Media{{Kind: "photo", Ref: "g1/1"}}
	photo.Entities = []bridge.Entity{{Kind: "bold", Offset: 0, Length: 3}}
	e.fake.AddHistory("g1", photo)
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"[Ảnh]\nxem này"})

	if _, err := e.st.Pool().Exec(ctx, `DELETE FROM files WHERE object_key = 'full'`); err != nil {
		t.Fatal(err)
	}
	e.eventually(func() bool {
		var withFile int
		err := e.st.Pool().QueryRow(ctx,
			`SELECT count(*) FROM messages WHERE chat_id = $1 AND text = 'xem này' AND media_kind <> 0`, chatID).Scan(&withFile)
		return err == nil && withFile == 1
	}, func() string { return "the photo never got its picture: " + strings.Join(e.texts(chatID), "|") })
	var raw []byte
	if err := e.st.Pool().QueryRow(ctx, `SELECT content FROM messages WHERE chat_id = $1 AND media_kind <> 0`, chatID).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var content appv1.Message
	if err := proto.Unmarshal(raw, &content); err != nil {
		t.Fatal(err)
	}
	if ents := content.GetEntities(); len(ents) != 1 || ents[0].GetOffset() != 0 || ents[0].GetLength() != 3 {
		t.Fatalf("entities = %v, want the bold span back at offset 0", ents)
	}
}
