package engine

import (
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
)

func TestUploadKindSticker(t *testing.T) {
	cases := map[string]struct {
		kind appv1.MediaKind
		ok   bool
	}{
		"image/webp":              {appv1.MediaKind_MEDIA_KIND_PHOTO, true},
		"video/webm":              {appv1.MediaKind_MEDIA_KIND_VIDEO, true},
		"application/x-tgsticker": {appv1.MediaKind_MEDIA_KIND_DOCUMENT, true},
		"":                        {0, false},
	}
	for mime, want := range cases {
		kind, ok := uploadKind(bridge.Media{Kind: "sticker", MimeType: mime})
		if kind != want.kind || ok != want.ok {
			t.Errorf("sticker %q: got (%v, %v), want (%v, %v)", mime, kind, ok, want.kind, want.ok)
		}
	}
}

// An animated sticker is stored under a name the apps recognise, whatever name Telegram gave it.
func TestFileNameOfAnimatedSticker(t *testing.T) {
	got := fileNameOf(bridge.Media{Kind: "sticker", Name: "AnimatedSticker.tgs", MimeType: "application/x-tgsticker"})
	if got != "sticker.tgs" {
		t.Fatalf("file name = %q, want sticker.tgs", got)
	}
}

// A GIF is a looping clip under a name the apps recognise; a GIF of another type stays a file.
func TestGifIsStoredAsLoopingClip(t *testing.T) {
	clip := bridge.Media{Kind: "gif", Name: "giphy.mp4", MimeType: "video/mp4"}
	if kind, ok := uploadKind(clip); kind != appv1.MediaKind_MEDIA_KIND_VIDEO || !ok {
		t.Fatalf("gif mp4: got (%v, %v), want video", kind, ok)
	}
	if got := fileNameOf(clip); got != "gif.mp4" {
		t.Fatalf("file name = %q, want gif.mp4", got)
	}
	other := bridge.Media{Kind: "gif", Name: "old.gif", MimeType: "image/gif"}
	if kind, ok := uploadKind(other); kind != appv1.MediaKind_MEDIA_KIND_DOCUMENT || !ok {
		t.Fatalf("gif image: got (%v, %v), want document", kind, ok)
	}
	if got := fileNameOf(other); got != "old.gif" {
		t.Fatalf("file name = %q, want old.gif", got)
	}
}

// A GIF whose type only its bytes tell is a clip or an image the apps play; anything else is not kept.
func TestGifOfAnUnstatedTypeIsStoredByItsBytes(t *testing.T) {
	cases := map[string]struct {
		kind appv1.MediaKind
		name string
		ok   bool
	}{
		"video/mp4":                {appv1.MediaKind_MEDIA_KIND_VIDEO, "gif.mp4", true},
		"video/webm":               {appv1.MediaKind_MEDIA_KIND_VIDEO, "gif.webm", true},
		"image/gif":                {appv1.MediaKind_MEDIA_KIND_PHOTO, "gif.gif", true},
		"image/webp":               {appv1.MediaKind_MEDIA_KIND_PHOTO, "gif.webp", true},
		"image/jpeg":               {0, "", false},
		"application/octet-stream": {0, "", false},
	}
	for mime, want := range cases {
		if kind, name, ok := gifOfType(mime); kind != want.kind || name != want.name || ok != want.ok {
			t.Errorf("%s: got (%v, %q, %v), want %+v", mime, kind, name, ok, want)
		}
	}
}
