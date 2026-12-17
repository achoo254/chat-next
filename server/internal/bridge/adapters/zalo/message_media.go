package zalo

import (
	"context"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"time"

	"app.local/server/internal/bridge"
)

// Message types that carry a file, copied into Chat. The sidecar forwards zca-js's message
// content as is; for these it is an attachment object (zca-js TAttachmentContent:
// title, description, href, thumb, childnumber, action, params, type), href being
// the file on Zalo's CDN. Other clients also found the object as JSON text in a
// string (readAttachment). A voice message is AAC, sometimes with an M4A copy
// named in params; a GIF is an image or a clip, its type known only from its
// bytes. Photos, files and videos were seen on a real account (30/11/2026),
// voice messages and GIFs not yet: their shape is the one other zca-js clients read.
const (
	msgTypePhoto = "chat.photo"
	msgTypeFile  = "share.file"
	msgTypeVideo = "chat.video.msg"
	msgTypeVoice = "chat.voice"
	msgTypeGIF   = "chat.gif"
)

// Labels of files Chat does not copy from Zalo, in the engine's words (engine
// mediaLabels), so a Zalo voice message reads like a Telegram one that was not copied.
const (
	labelPhoto = "[Ảnh]"
	labelFile  = "[Tệp]"
	labelVideo = "[Video]"
	labelVoice = "[Tin nhắn thoại]"
	labelGIF   = "[GIF]"
)

// mediaRef starts the media ref of a file of a message: "media:<https URL>".
const mediaRef = "media:"

// mediaURLMax bounds a file URL: it is kept in memory with the message until the
// engine copies it. Zalo's signed links are far shorter.
const mediaURLMax = 2048

// mediaFileNameMax bounds the name of a file, in bytes.
const mediaFileNameMax = 255

// mediaTimeout bounds one file download, body included (100 MiB at least
// ~1.7 Mbit/s); the engine also gives up a download idle for a minute.
const mediaTimeout = 8 * time.Minute

// mediaHostSuffixes are the only hosts a file of a message is downloaded from.
// Zalo puts the href on its own CDN; this list is the one an independent zca-js
// client downloads from without the session (OpenClaw zalouser, monitor.ts:
// "*.zdn.vn", "*.dlfl.vn", "*.flchat.vn", "*.dlmd.me"), plus zadn.vn, the image
// CDN of profile photos (avatarHostSuffix), and the other file hosts Zalo's own
// web and desktop client may connect to (its Content-Security-Policy; a file on
// dlfl.vn is redirected to flchat.vn). Each of those domains is served by Zalo's own name servers (zadns, checked 30/11/2026).
var mediaHostSuffixes = []string{".zdn.vn", ".zadn.vn", ".dlfl.vn", ".flchat.vn", ".dlmd.me",
	".mdchat.me", ".pchat.vn", ".dlfl.me", ".dlfl.info", ".z-cdn.me"}

// mediaAllowed reports whether a file URL may be kept and fetched.
func mediaAllowed(raw string) bool {
	return cdnURLAllowed(raw, mediaURLMax, mediaHostSuffixes)
}

// attachment is the part of zca-js's attachment content the adapter reads.
type attachment struct {
	Title  string          `json:"title"`
	Href   string          `json:"href"`
	Params json.RawMessage `json:"params"` // JSON text in a string (or, defensively, an object)
}

// attachmentParams is what the adapter reads of an attachment's params.
type attachmentParams struct {
	FileSize looseString `json:"fileSize"`
	// M4A and M4AURL name the M4A copy of a voice message; clients disagree on the field.
	M4A    looseString `json:"m4a"`
	M4AURL looseString `json:"m4aUrl"`
}

// unquoted is the JSON inside raw when raw is a string holding JSON text, else raw.
func unquoted(raw json.RawMessage) json.RawMessage {
	var text string
	if err := json.Unmarshal(raw, &text); err == nil {
		return json.RawMessage(text)
	}
	return raw
}

// readAttachment reads the attachment object of a message's content.
func readAttachment(content json.RawMessage) (attachment, error) {
	var att attachment
	err := json.Unmarshal(unquoted(content), &att)
	return att, err
}

// readParams reads an attachment's params; what cannot be read is left empty.
func (att attachment) readParams() attachmentParams {
	var p attachmentParams
	if err := json.Unmarshal(unquoted(att.Params), &p); err != nil {
		return attachmentParams{}
	}
	return p
}

// fileURL is the URL of the file of a message of msgType: href, or for a voice
// message whose href cannot be fetched, its M4A copy when that can.
func (att attachment) fileURL(msgType string) string {
	if msgType != msgTypeVoice || mediaAllowed(att.Href) {
		return att.Href
	}
	p := att.readParams()
	for _, u := range []string{string(p.M4A), string(p.M4AURL)} {
		if mediaAllowed(u) {
			return u
		}
	}
	return att.Href
}

// messageContent is the text, the files and the entities of a message: a text, a
// file to copy, a shared link, or the label of content not copied.
func messageContent(ev wireEvent) (string, []bridge.Media, []bridge.Entity) {
	if text, media, ents, ok := linkContent(string(ev.MsgType), ev.Content); ok {
		return text, media, ents
	}
	if text, ents, ok := richTextContent(ev); ok {
		return text, nil, ents
	}
	text, media := plainContent(ev)
	// a text whose content is not a string is not a card
	if text == labelUnsupported && string(ev.MsgType) != msgTypeText {
		if text, media, ents, ok := cardContent(ev.Content); ok {
			return text, media, ents
		}
	}
	return text, media, nil
}

// plainContent is the text and the files of a message that is not a shared link.
func plainContent(ev wireEvent) (string, []bridge.Media) {
	switch string(ev.MsgType) {
	case msgTypeText:
		if text, ok := textContent(ev.Content); ok {
			return text, nil
		}
		if n, ok := readNotice(ev); ok {
			if text := n.text(); text != "" {
				return text, nil
			}
		}
	case msgTypeSticker:
		return stickerContent(ev.Content)
	case msgTypePhoto:
		return fileContent(ev, "photo", labelPhoto)
	case msgTypeFile:
		return fileContent(ev, "document", labelFile)
	case msgTypeVideo:
		return fileContent(ev, "video", labelVideo)
	case msgTypeVoice:
		return fileContent(ev, "voice", labelVoice)
	case msgTypeGIF:
		return fileContent(ev, "gif", labelGIF)
	}
	return labelUnsupported, nil
}

// stickerURL is where Zalo serves the picture of a sticker by its id: a public
// image on its CDN host, fetched without the session like the other files. Seen
// answering 200 with a PNG for a real sticker id and 404 for an unknown one.
const stickerURL = "https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?size=130&eid="

// stickerIDPattern is what a sticker id looks like: digits, as the content gives it.
var stickerIDPattern = regexp.MustCompile(`^[0-9]{1,18}$`)

// stickerContent turns a sticker message (its content names only the sticker's id
// and pack) into the picture the engine copies; without a usable id it is the label.
func stickerContent(content json.RawMessage) (string, []bridge.Media) {
	var s struct {
		ID looseString `json:"id"`
	}
	if err := json.Unmarshal(content, &s); err != nil || !stickerIDPattern.MatchString(string(s.ID)) {
		return labelSticker, nil
	}
	url := stickerURL + string(s.ID)
	if !mediaAllowed(url) {
		return labelSticker, nil
	}
	return "", []bridge.Media{{Ref: mediaRef + url, Kind: "sticker", MimeType: "image/png"}}
}

// fileContent turns an attachment into the file the engine copies. Without a URL
// on Zalo's CDN there is nothing to fetch: the message is the label instead (with
// the name of a file, as the engine words a file it did not copy).
func fileContent(ev wireEvent, kind, label string) (string, []bridge.Media) {
	att, err := readAttachment(ev.Content)
	if err != nil {
		return label, nil
	}
	name := ""
	if kind == "document" {
		name = strings.TrimSpace(att.Title)
		if len(name) > mediaFileNameMax {
			name = truncateUTF8(name, mediaFileNameMax)
		}
	}
	url := att.fileURL(string(ev.MsgType))
	if !mediaAllowed(url) {
		if name != "" {
			return strings.TrimSuffix(label, "]") + ": " + name + "]", nil
		}
		return label, nil
	}
	return "", []bridge.Media{{Ref: mediaRef + url, Kind: kind, Name: name, Size: att.fileSize()}}
}

// refusedFileHost reports whether ev carries a file whose URL is not one the adapter
// fetches, and the host it names (logHost): the message is then only a label, and the
// log has to tell which host to look into.
func refusedFileHost(ev wireEvent) (string, bool) {
	switch string(ev.MsgType) {
	case msgTypePhoto, msgTypeFile, msgTypeVideo, msgTypeVoice, msgTypeGIF:
	default:
		return "", false
	}
	att, err := readAttachment(ev.Content)
	if err != nil {
		return "unreadable", true
	}
	url := att.fileURL(string(ev.MsgType))
	return logHost(url), !mediaAllowed(url)
}

// fileSize is the size an attachment's params state, 0 when unknown.
func (att attachment) fileSize() int64 {
	n, err := strconv.ParseInt(string(att.readParams().FileSize), 10, 64)
	if err != nil || n < 0 {
		return 0
	}
	return n
}

// fetchMessageFile streams the file of a message from Zalo's CDN, without the
// session: the href is a link anyone holding it can download.
func fetchMessageFile(ctx context.Context, cdn *cdnClient, raw string) (bridge.MediaStream, error) {
	return cdn.get(ctx, raw, mediaAllowed, mediaTimeout)
}
