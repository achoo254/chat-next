package engine_test

import (
	"bytes"
	"context"
	"encoding/binary"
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

// telegramFiles serves a file per media ref with its type, like Telegram.
type telegramFiles struct {
	*contracttest.Fake
	files map[string]typedFile
}

type typedFile struct {
	mime string
	data []byte
}

func (a *telegramFiles) Name() string { return "telegram" }

func (a *telegramFiles) FetchMedia(_ context.Context, _ bridge.Account, ref string) (bridge.MediaStream, error) {
	f := a.files[ref]
	return &typedStream{Reader: bytes.NewReader(f.data), mime: f.mime}, nil
}

type typedStream struct {
	*bytes.Reader
	mime string
}

func (s *typedStream) Close() error     { return nil }
func (s *typedStream) MimeType() string { return s.mime }
func (s *typedStream) Size() int64      { return s.Reader.Size() }

// A video, a GIF and a named document the owner's full storage refused are
// imported as labels; once files are deleted they get their file, the
// document keeps its name and the caption stays.
func TestVideosGIFsAndDocumentsRefusedByAFullStorageGetTheirFileOnceThereIsRoom(t *testing.T) {
	t.Cleanup(engine.SetLabelRetryEvery(50 * time.Millisecond)) // first cleanup: runs after the engine stopped
	e := newEnvWithMedia(t, true)
	ctx := context.Background()
	if _, err := e.st.Pool().Exec(ctx, `
		INSERT INTO files (public_id, tenant_id, owner_id, kind, mime_type, size, file_hash, source_hash, object_key)
		VALUES ('AAAAAAAAAAAAAAAAAAAAAA', 'primary', $1, 'document', 'application/pdf', $2, repeat('0', 64), repeat('0', 64), 'full')`,
		e.owner, int64(1)<<30); err != nil {
		t.Fatal(err)
	}
	e.adapter = &telegramFiles{Fake: e.fake, files: map[string]typedFile{
		"g1/1": {mime: "application/pdf", data: []byte("%PDF-1.4 hợp đồng")},
		"g1/2": {mime: "video/mp4", data: tinyMP4(16)},
		"g1/3": {mime: "video/mp4", data: tinyMP4(32)},
	}}
	conv := e.group("g1")
	doc := e.msg("1", lan, "hợp đồng", 0)
	doc.Media = []bridge.Media{{Kind: "document", Ref: "g1/1", Name: "a.pdf", MimeType: "application/pdf"}}
	video := e.msg("2", lan, "", 1)
	video.Media = []bridge.Media{{Kind: "video", Ref: "g1/2", MimeType: "video/mp4"}}
	gif := e.msg("3", lan, "", 2)
	gif.Media = []bridge.Media{{Kind: "gif", Ref: "g1/3", MimeType: "video/mp4"}}
	e.fake.AddHistory("g1", doc, video, gif)
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"[Tệp: a.pdf]\nhợp đồng", "[Video]", "[GIF]"})

	if _, err := e.st.Pool().Exec(ctx, `DELETE FROM files WHERE object_key = 'full'`); err != nil {
		t.Fatal(err)
	}
	e.eventually(func() bool {
		var withFile int
		err := e.st.Pool().QueryRow(ctx,
			`SELECT count(*) FROM messages WHERE chat_id = $1 AND media_kind <> 0`, chatID).Scan(&withFile)
		return err == nil && withFile == 3
	}, func() string { return "the files never came back: " + strings.Join(e.texts(chatID), "|") })
	rows, err := e.st.Pool().Query(ctx, `
		SELECT m.text, f.file_name FROM messages m
		JOIN message_files mf ON mf.chat_id = m.chat_id AND mf.seq = m.seq
		JOIN files f ON f.id = mf.file_id
		WHERE m.chat_id = $1 ORDER BY m.seq`, chatID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var text, name string
		if err := rows.Scan(&text, &name); err != nil {
			t.Fatal(err)
		}
		got = append(got, text+"="+name)
	}
	if want := "hợp đồng=a.pdf|=video.mp4|=gif.mp4"; strings.Join(got, "|") != want {
		t.Fatalf("restored = %q, want %q", strings.Join(got, "|"), want)
	}
}

// tinyMP4 is a minimal movie of one second: ftyp, moov with mvhd and one video
// track, then mdat of mdatSize bytes (which makes two files differ).
func tinyMP4(mdatSize int) []byte {
	box := func(typ string, payload ...[]byte) []byte {
		body := bytes.Join(payload, nil)
		b := binary.BigEndian.AppendUint32(nil, uint32(8+len(body)))
		return append(append(b, typ...), body...)
	}
	mvhd := make([]byte, 100)
	binary.BigEndian.PutUint32(mvhd[12:], 1000) // timescale
	binary.BigEndian.PutUint32(mvhd[16:], 1000) // duration
	tkhd := make([]byte, 84)
	binary.BigEndian.PutUint32(tkhd[76:], 320<<16)
	binary.BigEndian.PutUint32(tkhd[80:], 240<<16)
	hdlr := make([]byte, 24)
	copy(hdlr[8:], "vide")
	moov := box("moov", box("mvhd", mvhd), box("trak", box("tkhd", tkhd), box("mdia", box("hdlr", hdlr))))
	ftyp := box("ftyp", []byte("isom\x00\x00\x02\x00isomiso2mp41"))
	return append(append(ftyp, moov...), box("mdat", make([]byte, mdatSize))...)
}

// A restore leaves the last tenth of the owner's storage to new files: while
// the storage is past the share the owner is warned about, a label keeps it;
// once there is room below it, the file comes back.
func TestARestoreWaitsWhileTheStorageIsAlmostFull(t *testing.T) {
	t.Cleanup(engine.SetLabelRetryEvery(50 * time.Millisecond)) // first cleanup: runs after the engine stopped
	e := newEnvWithMedia(t, true)
	ctx := context.Background()
	fill := func(size int64) {
		t.Helper()
		if _, err := e.st.Pool().Exec(ctx, `DELETE FROM files WHERE object_key = 'full'`); err != nil {
			t.Fatal(err)
		}
		if _, err := e.st.Pool().Exec(ctx, `
			INSERT INTO files (public_id, tenant_id, owner_id, kind, mime_type, size, file_hash, source_hash, object_key)
			VALUES ('AAAAAAAAAAAAAAAAAAAAAA', 'primary', $1, 'document', 'application/pdf', $2, repeat('0', 64), repeat('0', 64), 'full')`,
			e.owner, size); err != nil {
			t.Fatal(err)
		}
	}
	fill(1 << 30) // the whole quota
	e.adapter = &telegramFiles{Fake: e.fake, files: map[string]typedFile{"g1/1": {mime: "video/mp4", data: tinyMP4(16)}}}
	conv := e.group("g1")
	video := e.msg("1", lan, "", 0)
	video.Media = []bridge.Media{{Kind: "video", Ref: "g1/1", MimeType: "video/mp4"}}
	e.fake.AddHistory("g1", video)
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"[Video]"})

	fill(1 << 30 / 100 * 95)           // room for the file, but past 90%
	time.Sleep(500 * time.Millisecond) // ten retry periods
	if got := e.texts(chatID); strings.Join(got, "|") != "[Video]" {
		t.Fatalf("restored into an almost full storage: %q", got)
	}
	fill(1 << 30 / 2)
	e.eventually(func() bool {
		var withFile int
		err := e.st.Pool().QueryRow(ctx, `SELECT count(*) FROM messages WHERE chat_id = $1 AND media_kind <> 0`, chatID).Scan(&withFile)
		return err == nil && withFile == 1
	}, func() string { return "the video never came back: " + strings.Join(e.texts(chatID), "|") })
}
