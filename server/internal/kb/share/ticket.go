package share

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"app.local/server/internal/kb"
)

// A ticket lets a page of the share site load one file: the grant that
// opened the page (document, secret link or none, version shown), the file
// and what for, until it expires. It never holds the link's token, and the
// knowledge base checks the grant again at each opening, so revoking a link
// or unpublishing stops the next load at once. Its binary form, in base64url:
//
//	use(1) document(16) link(16, zero when public) version(4) file(16) expires(8) mac(16)
//
// mac is the first 16 bytes of HMAC-SHA256 over everything before it.
const (
	ticketBody = 1 + 16 + 16 + 4 + 16 + 8
	ticketMAC  = 16
	// ticketTTL is how long a page's tickets last: a download clicked
	// later asks for a reload.
	ticketTTL = 15 * time.Minute
	// viewerTTL is how long the Office viewer's frame and file tickets
	// last: the frame loads them at once, and one that leaks out of the
	// frame is soon useless.
	viewerTTL = 60 * time.Second
)

// The Office viewer's pages, which send no file themselves: the share
// site's page holding the frame, and the frame on the viewer host.
const (
	useViewPage kb.FileUse = 100 + iota
	useFrame
)

// The uses a ticket is for, by route.
var useByte = map[kb.FileUse]byte{kb.UseDownload: 'f', kb.UsePDF: 'p', kb.UseImage: 'i',
	useViewPage: 'v', useFrame: 'o', kb.UseOfficeView: 'w'}

// ttlOf is how long a ticket for use lasts.
func ttlOf(use kb.FileUse) time.Duration {
	if use == useFrame || use == kb.UseOfficeView {
		return viewerTTL
	}
	return ticketTTL
}

var (
	errTicket        = errors.New("share: bad ticket")
	errTicketExpired = errors.New("share: ticket expired")
)

type tickets struct {
	key []byte
	now func() time.Time
}

// TicketKey derives the key of the share site's tickets from a secret of
// the server, apart from every other use of that secret.
func TicketKey(secret []byte) []byte {
	m := hmac.New(sha256.New, secret)
	m.Write([]byte("kb share ticket v1"))
	return m.Sum(nil)
}

func (t tickets) mac(body []byte) []byte {
	m := hmac.New(sha256.New, t.key)
	m.Write(body)
	return m.Sum(nil)[:ticketMAC]
}

// issue signs a ticket for file id of g, for use.
func (t tickets) issue(g kb.Grant, id string, use kb.FileUse) (string, bool) {
	doc, ok1 := uuidBytes(g.DocumentID)
	file, ok2 := uuidBytes(id)
	link := make([]byte, 16)
	ok3 := true
	if g.LinkID != "" {
		link, ok3 = uuidBytes(g.LinkID)
	}
	b0, known := useByte[use]
	if !ok1 || !ok2 || !ok3 || !known || g.Version < 1 {
		return "", false
	}
	b := make([]byte, 0, ticketBody+ticketMAC)
	b = append(b, b0)
	b = append(b, doc...)
	b = append(b, link...)
	b = binary.BigEndian.AppendUint32(b, uint32(g.Version))
	b = append(b, file...)
	b = binary.BigEndian.AppendUint64(b, uint64(t.now().Add(ttlOf(use)).Unix()))
	b = append(b, t.mac(b)...)
	return base64.RawURLEncoding.EncodeToString(b), true
}

// open checks a ticket for use and returns its grant and file.
func (t tickets) open(s string, use kb.FileUse) (kb.Grant, string, error) {
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || len(b) != ticketBody+ticketMAC {
		return kb.Grant{}, "", errTicket
	}
	body, mac := b[:ticketBody], b[ticketBody:]
	if b0, known := useByte[use]; !known || !hmac.Equal(mac, t.mac(body)) || body[0] != b0 {
		return kb.Grant{}, "", errTicket
	}
	if time.Unix(int64(binary.BigEndian.Uint64(body[53:61])), 0).Before(t.now()) {
		return kb.Grant{}, "", errTicketExpired
	}
	g := kb.Grant{DocumentID: uuidString(body[1:17]), Version: int(binary.BigEndian.Uint32(body[33:37]))}
	if link := body[17:33]; !allZero(link) {
		g.LinkID = uuidString(link)
	}
	return g, uuidString(body[37:53]), nil
}

func uuidBytes(id string) ([]byte, bool) {
	h := strings.ReplaceAll(id, "-", "")
	b, err := hex.DecodeString(h)
	return b, err == nil && len(b) == 16 && len(id) == 36
}

func uuidString(b []byte) string {
	h := hex.EncodeToString(b)
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func allZero(b []byte) bool {
	for _, c := range b {
		if c != 0 {
			return false
		}
	}
	return true
}
