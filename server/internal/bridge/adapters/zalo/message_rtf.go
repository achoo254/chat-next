package zalo

import (
	"encoding/json"
	"strings"
	"unicode/utf16"

	"app.local/server/internal/bridge"
)

// actionRichText is the action of a text message with formatting (bold, italic,
// colour…): Zalo sends it as a "webchat" whose content is an object, the text in
// its title and the formatting in params.styles. Seen on a real account 17/12/2026.
const actionRichText = "rtf"

// richText is the part of a formatted text message's content the adapter reads.
type richText struct {
	Title  string          `json:"title"`
	Action string          `json:"action"`
	Params json.RawMessage `json:"params"`
}

// richStyle is one formatted range: its start and length in UTF-16 code units of
// the title, and its styles, comma separated codes such as "b" or "b,c_db342e".
type richStyle struct {
	Start int    `json:"start"`
	Len   int    `json:"len"`
	St    string `json:"st"`
}

// richStyleKinds are the Zalo style codes Chat has an entity for. Colour ("c_…"),
// size ("f_…"), list ("lst_…") and indent ("ind_…") have none and are dropped.
var richStyleKinds = map[string]string{
	"b": "bold",
	"i": "italic",
	"u": "underline",
	"s": "strike",
}

// richTextContent is the text and the entities of a formatted text message; ok is
// false when the message is not one or has no text. Formatting that cannot be read,
// or lies outside the text, is dropped and the text is kept.
func richTextContent(ev wireEvent) (string, []bridge.Entity, bool) {
	if string(ev.MsgType) != msgTypeText {
		return "", nil, false
	}
	var rt richText
	if err := json.Unmarshal(unquoted(ev.Content), &rt); err != nil || rt.Action != actionRichText || rt.Title == "" {
		return "", nil, false
	}
	var params struct {
		Styles []richStyle `json:"styles"`
	}
	if json.Unmarshal(unquoted(rt.Params), &params) != nil {
		return rt.Title, nil, true
	}
	n := len(utf16.Encode([]rune(rt.Title)))
	var ents []bridge.Entity
	for _, s := range params.Styles {
		if s.Start < 0 || s.Len <= 0 || s.Start+s.Len > n {
			continue
		}
		for _, code := range strings.Split(s.St, ",") {
			if kind, ok := richStyleKinds[strings.TrimSpace(code)]; ok {
				ents = append(ents, bridge.Entity{Kind: kind, Offset: s.Start, Length: s.Len})
			}
		}
	}
	return rt.Title, ents, true
}
