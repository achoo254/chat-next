package engine_test

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"io"
	"testing"

	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/contracttest"
)

// fileFake is the fake app with files to download, by ref.
type fileFake struct {
	*contracttest.Fake
	files map[string][]byte
}

type byteStream struct{ *bytes.Reader }

func (byteStream) Close() error     { return nil }
func (byteStream) MimeType() string { return "application/octet-stream" } // as a CDN that does not say
func (s byteStream) Size() int64    { return s.Reader.Size() }

var _ io.Reader = byteStream{}

func (f *fileFake) FetchMedia(_ context.Context, _ bridge.Account, ref string) (bridge.MediaStream, error) {
	data, ok := f.files[ref]
	if !ok {
		return nil, errors.New("no such file")
	}
	return byteStream{bytes.NewReader(data)}, nil
}

// movingGIF is a GIF of two frames that loops, wide enough to get renditions.
func movingGIF(t *testing.T) []byte {
	t.Helper()
	g := &gif.GIF{LoopCount: 0}
	for _, c := range []color.Color{color.White, color.Black} {
		g.Image = append(g.Image, image.NewPaletted(image.Rect(0, 0, 900, 600), color.Palette{c, color.Gray{Y: 128}}))
		g.Delay = append(g.Delay, 10)
	}
	var b bytes.Buffer
	if err := gif.EncodeAll(&b, g); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestVoiceMessagesAndGIFsOfUnstatedTypeAreCopied(t *testing.T) {
	e := newEnvWithMedia(t, true)
	aac := append([]byte{0xFF, 0xF1, 0x50, 0x80}, bytes.Repeat([]byte{1}, 600)...)
	e.adapter = &fileFake{Fake: e.fake, files: map[string][]byte{
		"gif": movingGIF(t), "voice": aac, "page": []byte("<html>not a GIF</html>"),
	}}
	conv := e.group("g1")
	moving, voice, page := e.msg("1", lan, "", 0), e.msg("2", lan, "", 1), e.msg("3", lan, "", 2)
	moving.Media = []bridge.Media{{Kind: "gif", Ref: "gif"}}
	voice.Media = []bridge.Media{{Kind: "voice", Ref: "voice"}}
	page.Media = []bridge.Media{{Kind: "gif", Ref: "page"}}
	e.fake.AddHistory("g1", moving, voice, page)
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"[GIF]"}) // the last one; a message that is only a file has no text
	rows, err := e.st.Pool().Query(context.Background(), `
		SELECT f.kind || ' ' || f.mime_type || ' ' || f.file_name FROM message_files m JOIN files f ON f.id = m.file_id
		WHERE m.chat_id = $1 ORDER BY m.seq`, chatID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatal(err)
		}
		got = append(got, s)
	}
	want := []string{"photo image/gif gif.gif", "voice audio/aac voice.ogg"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("files = %q, want %q", got, want)
	}
}
