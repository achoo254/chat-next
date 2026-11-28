package stickers

import (
	"bytes"
	"testing"
)

func TestBuiltinPackHasEveryStickerInOrderAsStaticWebP(t *testing.T) {
	packs, err := Builtin()
	if err != nil {
		t.Fatal(err)
	}
	if len(packs) != 1 {
		t.Fatalf("%d built-in packs, want 1", len(packs))
	}
	p := packs[0]
	if p.SetName != "tieude_by_TieuDeStickerBot" || p.Title == "" {
		t.Fatalf("pack = %q %q", p.SetName, p.Title)
	}
	if len(p.Stickers) != 24 {
		t.Fatalf("%d stickers, want the 24 of the Telegram set", len(p.Stickers))
	}
	for i, s := range p.Stickers {
		if s.Position != i+1 || s.Emoji == "" {
			t.Fatalf("sticker %d = position %d emoji %q", i, s.Position, s.Emoji)
		}
		if !bytes.HasPrefix(s.Picture, []byte("RIFF")) || !bytes.Equal(s.Picture[8:12], []byte("WEBP")) {
			t.Fatalf("sticker %d is not a WebP picture", s.Position)
		}
		if bytes.Contains(s.Picture[:min(len(s.Picture), 256)], []byte("ANIM")) {
			t.Fatalf("sticker %d is animated; the built-in pictures are still", s.Position)
		}
	}
	if s, ok := p.Sticker(24); !ok || s.Position != 24 {
		t.Fatal("the last sticker is not found by its position")
	}
	if _, ok := p.Sticker(25); ok {
		t.Fatal("a position past the pack must not be found")
	}
}

func TestValidSetName(t *testing.T) {
	for name, want := range map[string]bool{
		"tieude_by_TieuDeStickerBot": true, "Animals": true, "": false, "1abc": false, "a b": false, "a/b": false,
	} {
		if got := ValidSetName(name); got != want {
			t.Errorf("ValidSetName(%q) = %v, want %v", name, got, want)
		}
	}
}
