package rpc

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kb"
	"connectrpc.com/connect"
	"google.golang.org/protobuf/encoding/protojson"
)

// Paths of knowledge base files on the media host, beside the chat's own
// media (/f/<token>, /u/<token>): the token is the only credential there,
// as for every media URL (no cookie reaches that host).
const (
	KBDownloadPrefix = "/f/kb/"
	KBUploadPrefix   = "/u/kb/"
)

const (
	// kbDownloadTTL bounds a download URL; the download checks the right
	// again, so a URL outliving a revocation opens nothing.
	kbDownloadTTL = 10 * time.Minute
	// kbUploadTTL bounds the start of an upload.
	kbUploadTTL = 15 * time.Minute
	// kbTransferTimeout is how long one transfer may take on a slow line:
	// 25 MB does not fit the server's 30 s read and 60 s write bounds.
	kbTransferTimeout = 15 * time.Minute
	// kbTokenMax bounds a token read from a URL; a signed upload carries a
	// name of at most 200 characters.
	kbTokenMax = 4096
	kbMACLen   = 16
)

var (
	errKBBadToken = errors.New("kb: invalid transfer token")
	errKBExpired  = errors.New("kb: transfer token expired")
)

// KBTransfers signs the short-lived URLs of knowledge base files and serves
// them on the media host. The right to a file is checked by package kb both
// when a URL is signed and when it is used.
type KBTransfers struct {
	kb       *kb.Service
	tenantID string
	origin   string
	keys     [][]byte // current first
	now      func() time.Time
	logger   *slog.Logger
}

// NewKBTransfers serves the files of svc from the media host at
// mediaOrigin, with tokens signed under a key derived from the session key
// (its own label: a media or export token never opens a knowledge base file,
// and the reverse); tokens signed under the previous key still verify.
func NewKBTransfers(svc *kb.Service, tenantID, mediaOrigin string, sessionKey, previousKey []byte, logger *slog.Logger) (*KBTransfers, error) {
	if svc == nil || tenantID == "" || mediaOrigin == "" || len(sessionKey) == 0 || logger == nil {
		return nil, errors.New("rpc: knowledge base transfers need the service, tenant, media origin, session key and logger")
	}
	t := &KBTransfers{kb: svc, tenantID: tenantID, origin: strings.TrimSuffix(mediaOrigin, "/"), now: time.Now, logger: logger}
	for i, k := range [][]byte{sessionKey, previousKey} {
		if i > 0 && len(k) == 0 {
			continue
		}
		mac := hmac.New(sha256.New, k)
		mac.Write([]byte("chat kb transfer tokens v1"))
		t.keys = append(t.keys, mac.Sum(nil))
	}
	return t, nil
}

// kbGrant is what a transfer token proves. Kind d: viewer may download file
// until expires. Kind u: viewer may upload one file under the operation id
// with these fields until expires.
type kbGrant struct {
	Kind    string   `json:"k"`
	Tenant  string   `json:"t"`
	Viewer  int64    `json:"v"`
	Expires int64    `json:"e"`
	File    string   `json:"f,omitempty"`
	Name    string   `json:"n,omitempty"`
	Lang    string   `json:"l,omitempty"`
	Scope   kb.Scope `json:"s,omitempty"`
	Coll    string   `json:"c,omitempty"`
	Keep    bool     `json:"d,omitempty"`
	Hidden  bool     `json:"h,omitempty"`
	OpID    string   `json:"o,omitempty"`
	// Inline: the download is shown in place (a PDF checked safe).
	Inline bool `json:"i,omitempty"`
	// Doc and Base: the upload is the next version of this document, made
	// from version Base.
	Doc  string `json:"x,omitempty"`
	Base int    `json:"b,omitempty"`
}

const (
	kbGrantDownload = "d"
	kbGrantUpload   = "u"
)

func (t *KBTransfers) mac(key, payload []byte) []byte {
	m := hmac.New(sha256.New, key)
	m.Write(payload)
	return m.Sum(nil)[:kbMACLen]
}

func (t *KBTransfers) sign(g kbGrant) string {
	payload, _ := json.Marshal(g) // a struct of strings, numbers and bools always marshals
	return base64.RawURLEncoding.EncodeToString(append(payload, t.mac(t.keys[0], payload)...))
}

// open verifies a token of kind and returns its grant: errKBBadToken when
// it is malformed, forged, of another kind or tenant; errKBExpired when it
// is past its time.
func (t *KBTransfers) open(token, kind string) (kbGrant, error) {
	if len(token) > kbTokenMax {
		return kbGrant{}, errKBBadToken
	}
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || len(raw) <= kbMACLen {
		return kbGrant{}, errKBBadToken
	}
	payload, sum := raw[:len(raw)-kbMACLen], raw[len(raw)-kbMACLen:]
	valid := false
	for _, k := range t.keys {
		if hmac.Equal(sum, t.mac(k, payload)) {
			valid = true
			break
		}
	}
	if !valid {
		return kbGrant{}, errKBBadToken
	}
	var g kbGrant
	if err := json.Unmarshal(payload, &g); err != nil || g.Kind != kind || g.Tenant != t.tenantID || g.Viewer <= 0 {
		return kbGrant{}, errKBBadToken
	}
	if !t.now().Before(time.Unix(g.Expires, 0)) {
		return kbGrant{}, errKBExpired
	}
	return g, nil
}

// downloadURL signs a download URL of a file v may read now; inline, a URL
// that shows a PDF checked safe in place.
func (t *KBTransfers) downloadURL(ctx context.Context, v kb.Viewer, fileID string, inline bool) (*appv1.GetKbFileUrlResponse, error) {
	var f kb.FileInfo
	var err error
	if inline {
		f, err = t.kb.ViewablePDF(ctx, v, fileID)
	} else {
		f, err = t.kb.StatFile(ctx, v, fileID)
	}
	if err != nil {
		return nil, err
	}
	expires := t.now().Add(kbDownloadTTL).Unix()
	token := t.sign(kbGrant{Kind: kbGrantDownload, Tenant: t.tenantID, Viewer: v.UserID, Expires: expires, File: f.ID, Inline: inline})
	return &appv1.GetKbFileUrlResponse{Url: t.origin + KBDownloadPrefix + token, ExpiresAt: expires, File: kbFileMessage(&f)}, nil
}

// imageURLs signs a download URL for each article image of a document v
// may read, by the address its Markdown writes.
func (t *KBTransfers) imageURLs(ctx context.Context, v kb.Viewer, docID string) (map[string]string, int64, error) {
	images, err := t.kb.ArticleImages(ctx, v, docID)
	if err != nil || len(images) == 0 {
		return nil, 0, err
	}
	expires := t.now().Add(kbDownloadTTL).Unix()
	out := make(map[string]string, len(images))
	for path, fileID := range images {
		out[path] = t.origin + KBDownloadPrefix + t.sign(kbGrant{Kind: kbGrantDownload, Tenant: t.tenantID, Viewer: v.UserID, Expires: expires, File: fileID})
	}
	return out, expires, nil
}

// uploadURL checks what can be checked before the bytes are sent and signs
// an upload URL carrying the request. Without an operation id the server
// picks one, so a PUT sent again stores the file once.
func (t *KBTransfers) uploadURL(ctx context.Context, v kb.Viewer, m *appv1.CreateKbUploadRequest) (*appv1.CreateKbUploadResponse, error) {
	in := kb.NewFile{Name: m.GetName(), Lang: m.GetLang(), Scope: kbScope(m.GetScope()), CollectionID: m.GetCollectionId()}
	name, err := kb.CheckUpload(in, m.GetSize(), m.GetOpId())
	if err != nil {
		return nil, err
	}
	if m.GetDocumentId() != "" && m.GetBaseVersion() < 1 {
		return nil, fmt.Errorf("%w: a new version needs its base version", kb.ErrInvalid)
	}
	// A closed switch refuses here already rather than after the upload.
	st, err := t.kb.Status(ctx)
	if err != nil {
		return nil, err
	}
	if !st.Writable {
		return nil, kb.ErrClosed
	}
	opID := m.GetOpId()
	if opID == "" {
		b := make([]byte, 16)
		_, _ = rand.Read(b) // crypto/rand.Read never fails
		opID = "upload:" + hex.EncodeToString(b)
	}
	expires := t.now().Add(kbUploadTTL).Unix()
	token := t.sign(kbGrant{
		Kind: kbGrantUpload, Tenant: t.tenantID, Viewer: v.UserID, Expires: expires,
		Name: name, Lang: in.Lang, Scope: in.Scope, Coll: in.CollectionID, Keep: m.GetKeepDuplicate(), Hidden: m.GetHiddenFromAi(), OpID: opID,
		Doc: m.GetDocumentId(), Base: int(m.GetBaseVersion()),
	})
	return &appv1.CreateKbUploadResponse{Url: t.origin + KBUploadPrefix + token, ExpiresAt: expires}, nil
}

// ServeHTTP serves GET and HEAD of KBDownloadPrefix + token and PUT of
// KBUploadPrefix + token on the media host. A forged or expired token is
// 403; a file the viewer may no longer read is 404, whatever the reason.
func (t *KBTransfers) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
	// The token is the only credential, so any origin may read the answer
	// (the app fetches files into its own viewer).
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Expose-Headers", "Content-Length, Content-Disposition")
	switch {
	case strings.HasPrefix(r.URL.Path, KBDownloadPrefix) && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		t.serveDownload(w, r, strings.TrimPrefix(r.URL.Path, KBDownloadPrefix))
	case strings.HasPrefix(r.URL.Path, KBUploadPrefix) && r.Method == http.MethodPut:
		t.serveUpload(w, r, strings.TrimPrefix(r.URL.Path, KBUploadPrefix))
	default:
		h.Set("Allow", "GET, HEAD, PUT")
		kbHTTPError(w, http.StatusMethodNotAllowed, "kb_method", "method not allowed")
	}
}

func (t *KBTransfers) serveDownload(w http.ResponseWriter, r *http.Request, token string) {
	g, err := t.open(token, kbGrantDownload)
	if err != nil {
		kbHTTPError(w, http.StatusForbidden, "kb_bad_url", "the link is not valid or has expired")
		return
	}
	open := t.kb.OpenFile
	if g.Inline {
		// Signed inline only for a PDF checked safe; checked again as it opens.
		open = t.kb.OpenViewablePDF
	}
	dl, err := open(r.Context(), kb.Viewer{UserID: g.Viewer}, g.File)
	if err != nil {
		t.writeError(w, r, err)
		return
	}
	defer func() { _ = dl.Body.Close() }()
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Now().Add(kbTransferTimeout)) // best effort: not every writer supports deadlines
	if g.Inline {
		kb.SetInlinePDFHeaders(w.Header(), dl.File)
	} else {
		kb.SetDownloadHeaders(w.Header(), dl.File)
	}
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	if _, err := io.Copy(w, dl.Body); err != nil && r.Context().Err() == nil {
		t.logger.Warn("knowledge base download cut short", "file_id", dl.File.ID, "err", err)
	}
}

func (t *KBTransfers) serveUpload(w http.ResponseWriter, r *http.Request, token string) {
	g, err := t.open(token, kbGrantUpload)
	if err != nil {
		kbHTTPError(w, http.StatusForbidden, "kb_bad_url", "the link is not valid or has expired")
		return
	}
	rc := http.NewResponseController(w)
	deadline := time.Now().Add(kbTransferTimeout)
	_ = rc.SetReadDeadline(deadline) // best effort: not every writer supports deadlines
	_ = rc.SetWriteDeadline(deadline)
	var stored kb.StoredFile
	if g.Doc != "" {
		stored, err = t.kb.UploadVersion(r.Context(), kb.Viewer{UserID: g.Viewer}, kb.FileVersion{DocumentID: g.Doc, BaseVersion: g.Base, Body: r.Body}, g.OpID)
	} else {
		stored, err = t.kb.UploadFile(r.Context(), kb.Viewer{UserID: g.Viewer}, kb.NewFile{
			Name: g.Name, Body: r.Body, Lang: g.Lang, Scope: g.Scope, CollectionID: g.Coll, KeepDuplicate: g.Keep, HiddenFromAI: g.Hidden,
		}, g.OpID)
	}
	var dup *kb.DuplicateError
	switch {
	case errors.As(err, &dup):
		t.writeUpload(w, http.StatusConflict, &appv1.UploadKbFileResponse{Duplicates: kbFileMessages(dup.Existing)})
	case err != nil:
		t.writeError(w, r, err)
	default:
		t.writeUpload(w, http.StatusOK, &appv1.UploadKbFileResponse{Document: kbDocumentMessage(stored.Document), File: kbFileMessage(&stored.File)})
	}
}

func (t *KBTransfers) writeUpload(w http.ResponseWriter, status int, m *appv1.UploadKbFileResponse) {
	body, err := protojson.Marshal(m)
	if err != nil {
		t.logger.Error("knowledge base upload answer", "err", err)
		kbHTTPError(w, http.StatusInternalServerError, "internal", "internal error")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

// kbHTTPStatus is the HTTP status of a Connect code of kbError.
var kbHTTPStatus = map[connect.Code]int{
	connect.CodeNotFound:           http.StatusNotFound,
	connect.CodePermissionDenied:   http.StatusNotFound,
	connect.CodeInvalidArgument:    http.StatusBadRequest,
	connect.CodeFailedPrecondition: http.StatusServiceUnavailable,
	connect.CodeResourceExhausted:  http.StatusInsufficientStorage,
	connect.CodeAlreadyExists:      http.StatusConflict,
	connect.CodeAborted:            http.StatusConflict,
}

// writeError answers an error of package kb with its code word, the same
// as the RPCs; anything else is logged and answered 500.
func (t *KBTransfers) writeError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, kb.ErrTooLarge) {
		kbHTTPError(w, http.StatusRequestEntityTooLarge, "kb_too_large", "the file is larger than 25 MB")
		return
	}
	var ce *connect.Error
	if errors.As(kbError(err), &ce) {
		if status, ok := kbHTTPStatus[ce.Code()]; ok {
			word, msg, _ := strings.Cut(ce.Message(), ": ")
			kbHTTPError(w, status, word, msg)
			return
		}
	}
	if r.Context().Err() != nil {
		// The client went away mid-transfer.
		t.logger.Debug("knowledge base transfer ended by the client", "err", err)
		return
	}
	// Never the path: it holds the token.
	t.logger.Error("knowledge base transfer failed", "method", r.Method, "err", err)
	kbHTTPError(w, http.StatusInternalServerError, "internal", "internal error")
}

func kbHTTPError(w http.ResponseWriter, status int, code, message string) {
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"code": code, "message": message})
}
