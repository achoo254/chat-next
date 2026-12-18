package engine

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf16"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"app.local/server/internal/media"
)

// tgsMime is the type of Telegram's animated stickers: gzipped Lottie JSON.
const tgsMime = "application/x-tgsticker"

// gifMime is the type of the clip Telegram sends for a GIF.
const gifMime = "video/mp4"

// uploadKind maps a media kind of an adapter to a kind of Chat's media
// service; ok is false for what Chat cannot show (animated Lottie stickers,
// locations, polls, contacts).
func uploadKind(m bridge.Media) (appv1.MediaKind, bool) {
	switch m.Kind {
	case "photo":
		return appv1.MediaKind_MEDIA_KIND_PHOTO, true
	case "video":
		return appv1.MediaKind_MEDIA_KIND_VIDEO, true
	case "voice":
		return appv1.MediaKind_MEDIA_KIND_VOICE, true
	case "audio":
		return appv1.MediaKind_MEDIA_KIND_AUDIO, true
	case "document":
		return appv1.MediaKind_MEDIA_KIND_DOCUMENT, true
	case "gif":
		// Telegram sends GIFs as silent MP4 clips: the apps loop them in
		// place. Any other type stays a file.
		if m.MimeType == gifMime {
			return appv1.MediaKind_MEDIA_KIND_VIDEO, true
		}
		return appv1.MediaKind_MEDIA_KIND_DOCUMENT, true
	case "sticker":
		// A static sticker is an image and a video sticker a clip. The
		// animated Lottie kind (application/x-tgsticker) is kept as the
		// gzipped file (a document named *.tgs) that the apps play.
		switch m.MimeType {
		case "image/webp", "image/png":
			return appv1.MediaKind_MEDIA_KIND_PHOTO, true
		case "video/webm":
			return appv1.MediaKind_MEDIA_KIND_VIDEO, true
		case tgsMime:
			return appv1.MediaKind_MEDIA_KIND_DOCUMENT, true
		}
	}
	return 0, false
}

// mediaLabels are the words that stand in for a file the bridge did not
// copy (kinds Chat cannot show, files over the size cap, a failed copy).
// Telegram stickers, photos, videos, GIFs and documents whose copy failed get
// their file later (label_restore.go).
var mediaLabels = map[string]string{
	"photo": "Ảnh", "video": "Video", "voice": "Tin nhắn thoại", "audio": "Âm thanh", "sticker": "Nhãn dán",
	"gif": "GIF", "document": "Tệp", "location": "Vị trí", "contact": "Danh bạ", "poll": "Bình chọn",
}

// previewContent is Chat's link preview of the other app's; Chat checks it on import.
func previewContent(p *bridge.LinkPreview) *appv1.LinkPreview {
	return &appv1.LinkPreview{Url: p.URL, SiteName: p.SiteName, Title: p.Title, Description: p.Description}
}

// locationContent is Chat's shared place of the other app's; nil for none.
// Chat checks it on import.
func locationContent(l *bridge.Location) *appv1.Location {
	if l == nil {
		return nil
	}
	return &appv1.Location{Latitude: l.Lat, Longitude: l.Long, Title: l.Title, Address: l.Address}
}

// contactContent is Chat's shared contact of the other app's; nil for none.
// Chat checks it on import.
func contactContent(c *bridge.Contact) *appv1.SharedContact {
	if c == nil {
		return nil
	}
	return &appv1.SharedContact{Name: c.Name, Phone: c.Phone}
}

// copyContactPhoto stores the picture of a shared contact card as a file of the
// account's owner and returns the content that carries it on the card. A picture
// that cannot be copied leaves the card without one (nil, nil); a wait the other
// app asks for comes back as the error, like a file's.
func (r *runner) copyContactPhoto(ctx context.Context, c *bridge.Contact) (*appv1.Message, error) {
	file, err := r.copyPersonPhoto(ctx, c.PhotoRef)
	if err != nil {
		if isWait(err) {
			return nil, err
		}
		r.logger.Warn("copying a contact card's picture failed; the card is imported without it", "reason", err.Error())
		return nil, nil
	}
	return &appv1.Message{Contact: &appv1.SharedContact{Photo: file.Ref()}}, nil
}

// labelFor is the line that tells a reader what was in a message but is not
// shown: empty when the file was copied, or there was none.
func labelFor(m bridge.Message, copied bool) string {
	if copied || len(m.Media) == 0 {
		return ""
	}
	label, ok := mediaLabels[m.Media[0].Kind]
	if !ok {
		label = "Nội dung không hỗ trợ"
	}
	if name := m.Media[0].Name; name != "" && m.Media[0].Kind == "document" {
		label += ": " + name
	}
	return "[" + label + "]"
}

// withLabel puts label (and a line break when there is text) before the
// text, moving the entities with it.
func withLabel(label, text string, ents []bridge.Entity) (string, []bridge.Entity) {
	if label == "" {
		return text, ents
	}
	prefix := label
	if text != "" {
		prefix += "\n"
	}
	shift := len(utf16.Encode([]rune(prefix)))
	moved := make([]bridge.Entity, len(ents))
	for i, e := range ents {
		e.Offset += shift
		moved[i] = e
	}
	return prefix + text, moved
}

// copyFile downloads the file of m through the adapter and stores it as a
// file of the account's owner. It returns the message content that carries
// it, or nil when nothing was copied (no media service, a kind Chat cannot
// show, over the cap, or a failure: the message is then imported with a
// label, never dropped). A long wait the other app asks for during an import
// comes back as the error, so the batch is put off instead of labelled.
func (r *runner) copyFile(ctx context.Context, m bridge.Message) (*appv1.Message, error) {
	if r.e.mediaSvc == nil || len(m.Media) == 0 {
		return nil, nil
	}
	med := m.Media[0]
	kind, ok := uploadKind(med)
	if !ok {
		return nil, nil
	}
	limit := r.e.cfg.MediaMaxBytes
	if med.Size > limit {
		r.logTooLarge(med, med.Size)
		return nil, nil
	}
	stream, err := retryRateLimit(ctx, func() (bridge.MediaStream, error) {
		return r.adapter.FetchMedia(ctx, r.acct, med.Ref)
	})
	var wait *bridge.RateLimitError
	if errors.As(err, &wait) {
		// Only an import gets the wait back (see deferLongWaits): it puts the batch off,
		// nothing written yet, instead of importing the message with a label for good.
		return nil, err
	}
	if err != nil {
		r.logger.Warn("copying a file failed; the message is imported with a label", "kind", med.Kind, "reason", err.Error())
		return nil, nil
	}
	return r.storeStream(ctx, med, kind, stream)
}

// gifHeadLen is how many leading bytes tell the type of a GIF.
const gifHeadLen = 512

// gifOfType is how a GIF is stored when the other app does not say its type and its
// bytes do: a clip or an image, under a name the apps tell a GIF by (gif.mp4, gif.gif,
// gif.webp). ok is false for anything else, such as an error page.
func gifOfType(mime string) (kind appv1.MediaKind, name string, ok bool) {
	switch mime {
	case gifMime:
		return appv1.MediaKind_MEDIA_KIND_VIDEO, "gif.mp4", true
	case "video/webm":
		return appv1.MediaKind_MEDIA_KIND_VIDEO, "gif.webm", true
	case "image/gif":
		return appv1.MediaKind_MEDIA_KIND_PHOTO, "gif.gif", true
	case "image/webp":
		return appv1.MediaKind_MEDIA_KIND_PHOTO, "gif.webp", true
	}
	return 0, "", false
}

// logTooLarge tells that a file stays in the other app because of its size.
func (r *runner) logTooLarge(med bridge.Media, size int64) {
	r.logger.Info("a file over the copy limit is imported as a label", "kind", med.Kind, "size", size, "limit", r.e.cfg.MediaMaxBytes)
}

// storeStream stores the file of stream as a file of the account's owner and
// closes the stream. It returns nil, nil for a file over the cap and for a
// failed store (the caller then keeps its label).
func (r *runner) storeStream(ctx context.Context, med bridge.Media, kind appv1.MediaKind, stream bridge.MediaStream) (*appv1.Message, error) {
	limit := r.e.cfg.MediaMaxBytes
	defer func() { _ = stream.Close() }()
	if size := stream.Size(); size > limit {
		r.logTooLarge(med, size)
		return nil, nil
	}
	body, unwatch := watched(ctx, stream)
	defer unwatch()
	name := fileNameOf(med)
	if med.Kind == "gif" && med.MimeType == "" {
		buffered := bufio.NewReader(body)
		// A file shorter than this, or one that fails, shows again in the upload's own read.
		head, _ := buffered.Peek(gifHeadLen)
		mime := media.Sniff(head)
		var ok bool
		if kind, name, ok = gifOfType(mime); !ok {
			r.logger.Warn("a GIF of an unknown type is imported as a label", "mime", mime)
			return nil, nil
		}
		body = buffered
	}
	file, err := r.uploadPaced(ctx, media.StreamUpload{
		Kind: kind, FileName: name, Body: io.LimitReader(body, limit+1), MaxBytes: limit,
	})
	if err != nil {
		if errors.Is(err, media.ErrQuotaExceeded) {
			r.quotaRefusedAt = time.Now()
		}
		r.logger.Warn("storing a file failed; the message is imported with a label", "kind", med.Kind, "reason", err.Error())
		return nil, nil
	}
	// A file the owner had already comes back as the same row: the days Chat keeps
	// it (fileRetention) start again with this message.
	if _, err := r.e.db.pool.Exec(ctx, `UPDATE files SET created_at = now() WHERE id = $1 AND created_at < now() - interval '1 minute'`,
		file.ID); err != nil {
		return nil, fmt.Errorf("bridge: keep a copied file: %w", err)
	}
	return &appv1.Message{Media: file.Ref()}, nil
}

// uploadRetryWait is how long an import waits when the owner's upload rate is
// used up: the limit refills at two files a second, so half a second frees a
// slot.
const uploadRetryWait = 500 * time.Millisecond

// uploadPaced stores the file as the account's owner and, when the owner's
// upload rate is used up (an import copies many files at once), waits and
// tries again instead of giving the file up. The rate check comes before the
// body is read, so the same body can be offered again.
func (r *runner) uploadPaced(ctx context.Context, in media.StreamUpload) (*media.File, error) {
	for {
		file, err := r.e.mediaSvc.UploadStream(ctx, r.account.OwnerID, in)
		if !errors.Is(err, media.ErrRateLimited) {
			return file, err
		}
		if err := sleep(ctx, uploadRetryWait); err != nil {
			return nil, err
		}
	}
}

// fileNameOf is the name given to the stored file.
func fileNameOf(m bridge.Media) string {
	if m.MimeType == tgsMime {
		// The apps tell an animated sticker by this extension, whatever name Telegram gave.
		return "sticker.tgs"
	}
	if m.Kind == "gif" && m.MimeType == gifMime {
		// The apps tell a GIF from an ordinary video by this name.
		return "gif.mp4"
	}
	if m.Name != "" {
		return m.Name
	}
	ext := ""
	switch m.Kind {
	case "photo":
		ext = ".jpg"
	case "video":
		ext = ".mp4"
	case "voice":
		ext = ".ogg"
	case "audio":
		ext = ".mp3"
	}
	if i := strings.LastIndexByte(m.MimeType, '/'); i >= 0 && ext == "" {
		ext = "." + m.MimeType[i+1:]
	}
	return fmt.Sprintf("%s%s", m.Kind, ext)
}

// fileIdle is how long a download from the other app may go without a byte before it
// is given up: a stalled download (seen in production) otherwise holds the whole run.
var fileIdle = 60 * time.Second

// watched closes stream when no byte came for fileIdle, or when ctx ends, so a Read
// stuck on a stalled download returns. The returned stop ends the watch.
func watched(ctx context.Context, stream bridge.MediaStream) (io.Reader, func()) {
	idle := fileIdle // read once: the watch goroutine must not race a change of it
	var last atomic.Int64
	last.Store(time.Now().UnixNano())
	done := make(chan struct{})
	go func() {
		tick := time.NewTicker(idle / 6)
		defer tick.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				_ = stream.Close()
				return
			case <-tick.C:
				if time.Since(time.Unix(0, last.Load())) > idle {
					_ = stream.Close()
					return
				}
			}
		}
	}()
	return readerFunc(func(p []byte) (int, error) {
		n, err := stream.Read(p)
		if n > 0 {
			last.Store(time.Now().UnixNano())
		}
		return n, err
	}), func() { close(done) }
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

// hasContactPhoto reports that a message shares a contact card with a picture.
func hasContactPhoto(m bridge.Message) bool {
	return m.Contact != nil && m.Contact.PhotoRef != ""
}
