// Package stickers holds the sticker packs built into the server: every
// user's picker shows them (chat.ListStickerPacks). Each pack is the copy of
// a public Telegram sticker set, so a sticker sent into a synced Telegram chat
// goes out as that set's own sticker at the same position.
//
// A pack lives in builtin/ as pack.json (set short name, title, and per
// sticker its position, picture file and emoji, in the set's order) and one
// static 512 px WebP picture per sticker.
package stickers

import (
	"embed"
	"encoding/json"
	"fmt"
	"regexp"
	"sync"
)

//go:embed builtin/pack.json builtin/*.webp
var builtinFS embed.FS

// Sticker is one sticker of a built-in pack.
type Sticker struct {
	// Position is the place of the sticker in its pack, from 1; the Telegram
	// set has its sticker at the same position.
	Position int
	Emoji    string
	// Picture is the static WebP image shown in Chat.
	Picture []byte
}

// Pack is a built-in pack.
type Pack struct {
	// SetName is the short name of the Telegram set the pack copies.
	SetName  string
	Title    string
	Stickers []Sticker
}

// Sticker returns the sticker at position, or false.
func (p *Pack) Sticker(position int) (Sticker, bool) {
	for _, s := range p.Stickers {
		if s.Position == position {
			return s, true
		}
	}
	return Sticker{}, false
}

// setNamePattern is the shape of a Telegram sticker set short name.
var setNamePattern = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{0,63}$`)

// ValidSetName reports whether name can be a sticker set short name.
func ValidSetName(name string) bool { return setNamePattern.MatchString(name) }

type manifest struct {
	SetName  string `json:"set_name"`
	Title    string `json:"title"`
	Stickers []struct {
		Position int    `json:"position"`
		File     string `json:"file"`
		Emoji    string `json:"emoji"`
	} `json:"stickers"`
}

var (
	builtinOnce  sync.Once
	builtinPacks []*Pack
	builtinErr   error
)

// Builtin returns the built-in packs, read once from the embedded files.
// The packs are shared: callers must not change them.
func Builtin() ([]*Pack, error) {
	builtinOnce.Do(func() {
		var p *Pack
		p, builtinErr = load()
		if builtinErr == nil {
			builtinPacks = []*Pack{p}
		}
	})
	return builtinPacks, builtinErr
}

// load reads and checks the embedded pack: positions run 1..n in order and
// every picture is present.
func load() (*Pack, error) {
	raw, err := builtinFS.ReadFile("builtin/pack.json")
	if err != nil {
		return nil, fmt.Errorf("stickers: read manifest: %w", err)
	}
	var m manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("stickers: decode manifest: %w", err)
	}
	if !ValidSetName(m.SetName) || m.Title == "" || len(m.Stickers) == 0 {
		return nil, fmt.Errorf("stickers: manifest lacks a set name, title or stickers")
	}
	p := &Pack{SetName: m.SetName, Title: m.Title, Stickers: make([]Sticker, 0, len(m.Stickers))}
	for i, s := range m.Stickers {
		if s.Position != i+1 {
			return nil, fmt.Errorf("stickers: sticker %d has position %d", i+1, s.Position)
		}
		pic, err := builtinFS.ReadFile("builtin/" + s.File)
		if err != nil {
			return nil, fmt.Errorf("stickers: picture of sticker %d: %w", s.Position, err)
		}
		p.Stickers = append(p.Stickers, Sticker{Position: s.Position, Emoji: s.Emoji, Picture: pic})
	}
	return p, nil
}
