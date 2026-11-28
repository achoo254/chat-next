package engine

import (
	"testing"

	appv1 "app.local/server/gen/app/v1"
)

func TestOutStickerNamesThePackStickerOfAMessageOfOnePicture(t *testing.T) {
	ref := &appv1.StickerRef{SetName: "Pack_one", DocumentId: "123456789012345678", Emoji: "👍", Position: 4}
	got := outSticker(ref, 1)
	if got == nil || got.SetName != "Pack_one" || got.DocumentID != "123456789012345678" || got.Position != 4 {
		t.Fatalf("outSticker = %+v", got)
	}
	if outSticker(nil, 1) != nil {
		t.Fatal("a message without a sticker must not name one")
	}
	if outSticker(ref, 0) != nil || outSticker(ref, 2) != nil {
		t.Fatal("only a message of exactly one picture stands for a sticker")
	}
	if outSticker(&appv1.StickerRef{Position: 1}, 1) != nil {
		t.Fatal("a sticker without its pack cannot be sent as the app's own")
	}
}

func TestStickerFileNamesKeepWhatThePickerShows(t *testing.T) {
	for mime, want := range map[string]string{"image/webp": "sticker.webp", "image/png": "sticker.png", "video/webm": "sticker.webm",
		"application/x-tgsticker": "", "image/jpeg": ""} {
		if got := stickerName(mime); got != want {
			t.Errorf("stickerName(%q) = %q, want %q", mime, got, want)
		}
	}
	if clip("Tiểu Đệ", 3) != "Ti" || clip("abc", 5) != "abc" {
		t.Fatal("clip must cut on a character boundary")
	}
	if !digitsOnly("123") || digitsOnly("") || digitsOnly("12a") || digitsOnly("123456789012345678901") {
		t.Fatal("digitsOnly")
	}
}
