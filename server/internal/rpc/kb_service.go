package rpc

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/kb"
	"app.local/server/internal/kbmeaning"
	"connectrpc.com/connect"
)

// kbService implements KbService on package kb (ADR 0035). kb is nil when
// KB_ENABLED is off: every call then answers failed_precondition
// kb_disabled. transfers is nil when the server keeps no media (no media
// host to serve files from): file URLs then answer kb_files_off.
type kbService struct {
	appv1connect.UnimplementedKbServiceHandler
	kb           *kb.Service
	meaning      *kbmeaning.Coordinator
	transfers    *KBTransfers
	officeOrigin string
	shareOrigin  string
	logger       *slog.Logger
}

var errKBDisabled = connect.NewError(connect.CodeFailedPrecondition, errors.New("kb_disabled: the knowledge base is not turned on"))

// kbCall runs fn for the signed-in user as a viewer of the knowledge base.
// Every right is checked by package kb at the moment of the call; this
// layer only maps its errors.
func kbCall[Req, Resp any](ctx context.Context, s *kbService, req *connect.Request[Req],
	fn func(v kb.Viewer, msg *Req) (*Resp, error),
) (*connect.Response[Resp], error) {
	if s.kb == nil {
		return nil, errKBDisabled
	}
	sess, err := mustSession(ctx)
	if err != nil {
		return nil, err
	}
	resp, err := fn(kb.Viewer{UserID: sess.UserID}, req.Msg)
	if err != nil {
		return nil, fail(ctx, s.logger, req.Spec().Procedure, kbError(err))
	}
	return connect.NewResponse(resp), nil
}

// kbErrorCodes are the client errors of package kb, in the order they are
// tested (a ConflictError is tested before them).
var kbErrorCodes = []struct {
	err  error
	code connect.Code
	word string
}{
	{kb.ErrClosed, connect.CodeFailedPrecondition, "kb_closed"},
	{kb.ErrNotFound, connect.CodeNotFound, "kb_not_found"},
	{kb.ErrForbidden, connect.CodePermissionDenied, "kb_forbidden"},
	{kb.ErrOpReused, connect.CodeInvalidArgument, "kb_op_reused"},
	{kb.ErrInvalid, connect.CodeInvalidArgument, "kb_invalid"},
	{kb.ErrNotEmpty, connect.CodeFailedPrecondition, "kb_collection_not_empty"},
	{kb.ErrCaptureCap, connect.CodeResourceExhausted, "kb_capture_cap"},
	{kb.ErrCaptureOff, connect.CodeFailedPrecondition, "kb_capture_off"},
	{kb.ErrFilesOff, connect.CodeFailedPrecondition, "kb_files_off"},
	{kb.ErrTooLarge, connect.CodeInvalidArgument, "kb_too_large"},
	{kb.ErrUnsupportedType, connect.CodeInvalidArgument, "kb_unsupported_type"},
	{kb.ErrWrongContent, connect.CodeInvalidArgument, "kb_wrong_content"},
	{kb.ErrEncrypted, connect.CodeInvalidArgument, "kb_encrypted"},
	{kb.ErrUnsafeArchive, connect.CodeInvalidArgument, "kb_unsafe_archive"},
	{kb.ErrStorageFull, connect.CodeResourceExhausted, "kb_storage_full"},
	{kb.ErrNoFile, connect.CodeFailedPrecondition, "kb_no_file"},
	{kb.ErrDuplicate, connect.CodeAlreadyExists, "kb_duplicate"},
	{kb.ErrUndoExpired, connect.CodeFailedPrecondition, "kb_undo_expired"},
	{kb.ErrUndoUsed, connect.CodeFailedPrecondition, "kb_undo_used"},
	{kb.ErrUndoStale, connect.CodeFailedPrecondition, "kb_undo_stale"},
	{kb.ErrPDFBlocked, connect.CodeFailedPrecondition, "kb_pdf_blocked"},
	{kb.ErrShared, connect.CodePermissionDenied, "kb_shared"},
	{kb.ErrSecret, connect.CodeInvalidArgument, "kb_secret_detected"},
	{kb.ErrNeverKept, connect.CodeInvalidArgument, "kb_never_remembered"},
	{kb.ErrMemoryPaused, connect.CodeFailedPrecondition, "kb_memory_paused"},
	{kb.ErrSensitiveOff, connect.CodeFailedPrecondition, "kb_sensitive_off"},
	{kb.ErrTopicUnavailable, connect.CodeFailedPrecondition, "kb_topic_unavailable"},
	{kb.ErrMemoryRememberOnly, connect.CodeFailedPrecondition, "kb_memory_remember_only"},
	{kb.ErrMemoryChanged, connect.CodeAborted, "kb_memory_changed"},
	{kb.ErrIntelNotReader, connect.CodeFailedPrecondition, "kb_intel_not_reader"},
	{kb.ErrArchNotReader, connect.CodeFailedPrecondition, "kb_arch_not_reader"},
}

// KBError is kbError for the MCP tools, which answer the same code words.
func KBError(err error) error { return kbError(err) }

// kbError maps an error of package kb to a Connect error whose message
// starts with its code word; anything else passes through (an internal
// error). The text after the word is kb's own, which names no other user's
// data.
func kbError(err error) error {
	var conflict *kb.ConflictError
	if errors.As(err, &conflict) {
		return connect.NewError(connect.CodeAborted,
			fmt.Errorf("kb_conflict: the document changed; current_version=%d", conflict.Current))
	}
	if errors.Is(err, kb.ErrClosed) {
		// The reason (state, hold, log marks) is for the operators' log,
		// not the client: GetKbStatus tells the client what it may do.
		return connect.NewError(connect.CodeFailedPrecondition, errors.New("kb_closed: the knowledge base does not accept this now"))
	}
	for _, c := range kbErrorCodes {
		if errors.Is(err, c.err) {
			return connect.NewError(c.code, fmt.Errorf("%s: %w", c.word, err))
		}
	}
	return err
}

// ------------------------------------------------------------ conversions

var kbKinds = map[string]appv1.KbDocumentKind{
	"note":    appv1.KbDocumentKind_KB_DOCUMENT_KIND_NOTE,
	"process": appv1.KbDocumentKind_KB_DOCUMENT_KIND_PROCESS,
	"office":  appv1.KbDocumentKind_KB_DOCUMENT_KIND_OFFICE,
	"lab":     appv1.KbDocumentKind_KB_DOCUMENT_KIND_LAB,
	"web":     appv1.KbDocumentKind_KB_DOCUMENT_KIND_WEB,
	"journey": appv1.KbDocumentKind_KB_DOCUMENT_KIND_JOURNEY,
}

// kbKindName is the kind kb takes; an unknown value gives a name kb refuses.
func kbKindName(k appv1.KbDocumentKind) string {
	for name, v := range kbKinds {
		if v == k {
			return name
		}
	}
	return ""
}

var kbStates = map[kb.State]appv1.KbState{
	kb.StateLegacy:   appv1.KbState_KB_STATE_LEGACY,
	kb.StateFrozen:   appv1.KbState_KB_STATE_FROZEN,
	kb.StateChatRead: appv1.KbState_KB_STATE_CHAT_READ,
	kb.StateChat:     appv1.KbState_KB_STATE_CHAT,
}

func kbScopeMessage(sc kb.Scope) appv1.KbScope {
	switch sc {
	case kb.ScopePersonal:
		return appv1.KbScope_KB_SCOPE_PERSONAL
	case kb.ScopeLibrary:
		return appv1.KbScope_KB_SCOPE_LIBRARY
	}
	return appv1.KbScope_KB_SCOPE_UNSPECIFIED
}

// kbScope is the scope a request names: unspecified is empty (kb's
// default), a value this server does not know is a scope kb refuses.
func kbScope(sc appv1.KbScope) kb.Scope {
	switch sc {
	case appv1.KbScope_KB_SCOPE_UNSPECIFIED:
		return ""
	case appv1.KbScope_KB_SCOPE_PERSONAL:
		return kb.ScopePersonal
	case appv1.KbScope_KB_SCOPE_LIBRARY:
		return kb.ScopeLibrary
	}
	return kb.Scope(sc.String())
}

func kbUnix(t *time.Time) int64 {
	if t == nil {
		return 0
	}
	return t.Unix()
}

func kbFileMessage(f *kb.FileInfo) *appv1.KbFile {
	if f == nil {
		return nil
	}
	m := &appv1.KbFile{
		Id: f.ID, DocumentId: f.DocumentID, Name: f.Name, Mime: f.MIME, Size: f.Size, Sha256: f.SHA256, CreatedAt: f.CreatedAt.Unix(),
	}
	if e := f.Extraction; e != nil {
		m.Text = &appv1.KbFileText{State: e.State, Status: e.Status, Missing: e.Missing}
	}
	m.PdfCheck = f.PDFCheck
	return m
}

func kbFileMessages(fs []kb.FileInfo) []*appv1.KbFile {
	out := make([]*appv1.KbFile, len(fs))
	for i := range fs {
		out[i] = kbFileMessage(&fs[i])
	}
	return out
}

func kbDocumentMessage(d kb.Document) *appv1.KbDocument {
	m := &appv1.KbDocument{
		Id: d.ID, OwnerId: d.OwnerID, Scope: kbScopeMessage(d.Scope), CollectionId: d.CollectionID, Title: d.Title,
		Kind: kbKinds[d.Kind], Lang: d.Lang, TranslationGroupId: d.TranslationGroupID, IsPublic: d.IsPublic,
		Indexable: d.Indexable, HiddenFromAi: d.HiddenFromAI, AuthorName: d.AuthorName, SortOrder: int32(d.SortOrder),
		Version: int32(d.Version), Tags: d.Tags, CreatedAt: d.CreatedAt.Unix(), UpdatedAt: d.UpdatedAt.Unix(),
		DeletedAt: kbUnix(d.DeletedAt), File: kbFileMessage(d.File),
		Origin: d.Origin, OriginRef: d.OriginRef, AiModel: d.AIModel, ReviewedAt: kbUnix(d.ReviewedAt),
	}
	if d.Confidence != nil {
		m.Confidence = *d.Confidence
	}
	if d.DeletedAt != nil {
		m.PurgeAt = d.DeletedAt.Add(kb.TrashDays * 24 * time.Hour).Unix()
	}
	return m
}

func kbDocumentMessages(ds []kb.Document) []*appv1.KbDocument {
	out := make([]*appv1.KbDocument, len(ds))
	for i, d := range ds {
		out[i] = kbDocumentMessage(d)
	}
	return out
}

func kbCollectionMessage(c kb.Collection) *appv1.KbCollection {
	return &appv1.KbCollection{
		Id: c.ID, ParentId: c.ParentID, Name: c.Name, SortOrder: int32(c.SortOrder), HiddenFromAi: c.HiddenFromAI,
		Purpose: c.Purpose, CreatedAt: c.CreatedAt.Unix(), UpdatedAt: c.UpdatedAt.Unix(),
	}
}

func kbLinkMessages(refs []kb.LinkRef) []*appv1.KbLinkRef {
	out := make([]*appv1.KbLinkRef, len(refs))
	for i, r := range refs {
		out[i] = &appv1.KbLinkRef{DocumentId: r.DocumentID, Title: r.Title, Written: r.Written}
	}
	return out
}

func kbVersionMessage(v kb.VersionInfo) *appv1.KbVersionInfo {
	return &appv1.KbVersionInfo{
		Version: int32(v.Version), Title: v.Title, AuthorId: v.AuthorID, Via: v.Via, AiMade: v.AIMade, Summary: v.Summary,
		RestoredFrom: int32(v.RestoredFrom), ContentHash: v.ContentHash, CreatedAt: v.CreatedAt.Unix(),
	}
}

// ------------------------------------------------------------ status and reads

func (s *kbService) GetKbStatus(ctx context.Context, req *connect.Request[appv1.GetKbStatusRequest]) (*connect.Response[appv1.GetKbStatusResponse], error) {
	return kbCall(ctx, s, req, func(_ kb.Viewer, _ *appv1.GetKbStatusRequest) (*appv1.GetKbStatusResponse, error) {
		st, err := s.kb.Status(ctx)
		if err != nil {
			return nil, err
		}
		return &appv1.GetKbStatusResponse{
			State: kbStates[st.State], Hold: st.Hold, Readable: st.Readable, Writable: st.Writable, Shared: st.Shared,
			FilesEnabled: st.FilesEnabled && s.transfers != nil, MaxFileBytes: kb.MaxFileBytes, TrashDays: kb.TrashDays,
			OfficeOrigin: s.officeOrigin,
			ShareOrigin:  s.shareOrigin,
		}, nil
	})
}

func (s *kbService) ListKbDocuments(ctx context.Context, req *connect.Request[appv1.ListKbDocumentsRequest]) (*connect.Response[appv1.ListKbDocumentsResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.ListKbDocumentsRequest) (*appv1.ListKbDocumentsResponse, error) {
		docs, err := s.kb.ListMyDocuments(ctx, v, kbScope(m.GetScope()))
		if err != nil {
			return nil, err
		}
		return &appv1.ListKbDocumentsResponse{Documents: kbDocumentMessages(docs)}, nil
	})
}

func (s *kbService) ListKbCollections(ctx context.Context, req *connect.Request[appv1.ListKbCollectionsRequest]) (*connect.Response[appv1.ListKbCollectionsResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, _ *appv1.ListKbCollectionsRequest) (*appv1.ListKbCollectionsResponse, error) {
		cs, err := s.kb.ListCollections(ctx, v)
		if err != nil {
			return nil, err
		}
		out := make([]*appv1.KbCollection, len(cs))
		for i, c := range cs {
			out[i] = kbCollectionMessage(c)
		}
		return &appv1.ListKbCollectionsResponse{Collections: out}, nil
	})
}

func (s *kbService) ListKbPins(ctx context.Context, req *connect.Request[appv1.ListKbPinsRequest]) (*connect.Response[appv1.ListKbPinsResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, _ *appv1.ListKbPinsRequest) (*appv1.ListKbPinsResponse, error) {
		docs, err := s.kb.ListPins(ctx, v)
		if err != nil {
			return nil, err
		}
		return &appv1.ListKbPinsResponse{Documents: kbDocumentMessages(docs)}, nil
	})
}

func (s *kbService) ListKbTrash(ctx context.Context, req *connect.Request[appv1.ListKbTrashRequest]) (*connect.Response[appv1.ListKbTrashResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, _ *appv1.ListKbTrashRequest) (*appv1.ListKbTrashResponse, error) {
		docs, err := s.kb.ListTrash(ctx, v)
		if err != nil {
			return nil, err
		}
		return &appv1.ListKbTrashResponse{Documents: kbDocumentMessages(docs)}, nil
	})
}

func (s *kbService) GetKbDocument(ctx context.Context, req *connect.Request[appv1.GetKbDocumentRequest]) (*connect.Response[appv1.GetKbDocumentResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.GetKbDocumentRequest) (*appv1.GetKbDocumentResponse, error) {
		d, err := s.kb.GetDocument(ctx, v, m.GetId())
		if err != nil {
			return nil, err
		}
		links, err := s.kb.DocumentLinks(ctx, v, d.ID)
		if err != nil {
			return nil, err
		}
		resp := &appv1.GetKbDocumentResponse{
			Document: kbDocumentMessage(d.Document), Markdown: d.Markdown,
			Outgoing: kbLinkMessages(links.Outgoing), Backlinks: kbLinkMessages(links.Backlinks),
		}
		for _, src := range d.Sources {
			resp.Sources = append(resp.Sources, &appv1.KbChatSource{ChatId: src.ChatID, Seq: src.Seq, SavedAt: src.SavedAt.Unix()})
		}
		if s.transfers != nil {
			urls, expires, err := s.transfers.imageURLs(ctx, v, d.ID)
			if err != nil {
				return nil, err
			}
			resp.ImageUrls, resp.ImageUrlsExpireAt = urls, expires
		}
		return resp, nil
	})
}

func (s *kbService) ListKbVersions(ctx context.Context, req *connect.Request[appv1.ListKbVersionsRequest]) (*connect.Response[appv1.ListKbVersionsResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.ListKbVersionsRequest) (*appv1.ListKbVersionsResponse, error) {
		vs, err := s.kb.ListVersions(ctx, v, m.GetId())
		if err != nil {
			return nil, err
		}
		out := make([]*appv1.KbVersionInfo, len(vs))
		for i, vi := range vs {
			out[i] = kbVersionMessage(vi)
		}
		return &appv1.ListKbVersionsResponse{Versions: out}, nil
	})
}

func (s *kbService) GetKbVersion(ctx context.Context, req *connect.Request[appv1.GetKbVersionRequest]) (*connect.Response[appv1.GetKbVersionResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.GetKbVersionRequest) (*appv1.GetKbVersionResponse, error) {
		ver, err := s.kb.GetVersion(ctx, v, m.GetId(), int(m.GetVersion()))
		if err != nil {
			return nil, err
		}
		return &appv1.GetKbVersionResponse{Version: kbVersionMessage(ver.VersionInfo), Markdown: ver.Markdown}, nil
	})
}

// ------------------------------------------------------------ writes

func (s *kbService) CreateKbDocument(ctx context.Context, req *connect.Request[appv1.CreateKbDocumentRequest]) (*connect.Response[appv1.CreateKbDocumentResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.CreateKbDocumentRequest) (*appv1.CreateKbDocumentResponse, error) {
		d, err := s.kb.CreateDocument(ctx, v, kb.NewDocument{
			Title: m.GetTitle(), Markdown: m.GetMarkdown(), Kind: kbKindName(m.GetKind()), Lang: m.GetLang(),
			Scope: kbScope(m.GetScope()), CollectionID: m.GetCollectionId(),
		}, m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.CreateKbDocumentResponse{Document: kbDocumentMessage(d)}, nil
	})
}

func (s *kbService) EditKbDocument(ctx context.Context, req *connect.Request[appv1.EditKbDocumentRequest]) (*connect.Response[appv1.EditKbDocumentResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.EditKbDocumentRequest) (*appv1.EditKbDocumentResponse, error) {
		d, err := s.kb.EditDocument(ctx, v, m.GetId(), kb.Edit{
			BaseVersion: int(m.GetBaseVersion()), Title: m.GetTitle(), Markdown: m.GetMarkdown(), Summary: m.GetSummary(),
		}, m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.EditKbDocumentResponse{Document: kbDocumentMessage(d)}, nil
	})
}

func (s *kbService) RestoreKbVersion(ctx context.Context, req *connect.Request[appv1.RestoreKbVersionRequest]) (*connect.Response[appv1.RestoreKbVersionResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.RestoreKbVersionRequest) (*appv1.RestoreKbVersionResponse, error) {
		d, err := s.kb.RestoreVersion(ctx, v, m.GetId(), int(m.GetVersion()), int(m.GetBaseVersion()), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.RestoreKbVersionResponse{Document: kbDocumentMessage(d)}, nil
	})
}

func (s *kbService) MoveKbDocument(ctx context.Context, req *connect.Request[appv1.MoveKbDocumentRequest]) (*connect.Response[appv1.MoveKbDocumentResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.MoveKbDocumentRequest) (*appv1.MoveKbDocumentResponse, error) {
		d, err := s.kb.MoveDocument(ctx, v, m.GetId(), kb.Placement{CollectionID: m.GetCollectionId(), SortOrder: int(m.GetSortOrder())}, m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.MoveKbDocumentResponse{Document: kbDocumentMessage(d)}, nil
	})
}

func (s *kbService) SetKbDocumentScope(ctx context.Context, req *connect.Request[appv1.SetKbDocumentScopeRequest]) (*connect.Response[appv1.SetKbDocumentScopeResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SetKbDocumentScopeRequest) (*appv1.SetKbDocumentScopeResponse, error) {
		d, err := s.kb.SetScope(ctx, v, m.GetId(), kbScope(m.GetScope()), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.SetKbDocumentScopeResponse{Document: kbDocumentMessage(d)}, nil
	})
}

func (s *kbService) SetKbDocumentTags(ctx context.Context, req *connect.Request[appv1.SetKbDocumentTagsRequest]) (*connect.Response[appv1.SetKbDocumentTagsResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SetKbDocumentTagsRequest) (*appv1.SetKbDocumentTagsResponse, error) {
		d, err := s.kb.SetTags(ctx, v, m.GetId(), m.GetTags(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.SetKbDocumentTagsResponse{Document: kbDocumentMessage(d)}, nil
	})
}

func (s *kbService) SuggestKbTags(ctx context.Context, req *connect.Request[appv1.SuggestKbTagsRequest]) (*connect.Response[appv1.SuggestKbTagsResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SuggestKbTagsRequest) (*appv1.SuggestKbTagsResponse, error) {
		tags, err := s.kb.SuggestTags(ctx, v, m.GetId())
		if err != nil {
			return nil, err
		}
		return &appv1.SuggestKbTagsResponse{Tags: tags}, nil
	})
}

func (s *kbService) SetKbPinned(ctx context.Context, req *connect.Request[appv1.SetKbPinnedRequest]) (*connect.Response[appv1.SetKbPinnedResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SetKbPinnedRequest) (*appv1.SetKbPinnedResponse, error) {
		if err := s.kb.SetPinned(ctx, v, m.GetId(), m.GetPinned(), m.GetOpId()); err != nil {
			return nil, err
		}
		return &appv1.SetKbPinnedResponse{}, nil
	})
}

func (s *kbService) CreateKbCollection(ctx context.Context, req *connect.Request[appv1.CreateKbCollectionRequest]) (*connect.Response[appv1.CreateKbCollectionResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.CreateKbCollectionRequest) (*appv1.CreateKbCollectionResponse, error) {
		c, err := s.kb.CreateCollection(ctx, v, kb.NewCollection{Name: m.GetName(), ParentID: m.GetParentId(), SortOrder: int(m.GetSortOrder())}, m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.CreateKbCollectionResponse{Collection: kbCollectionMessage(c)}, nil
	})
}

func (s *kbService) MoveKbCollection(ctx context.Context, req *connect.Request[appv1.MoveKbCollectionRequest]) (*connect.Response[appv1.MoveKbCollectionResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.MoveKbCollectionRequest) (*appv1.MoveKbCollectionResponse, error) {
		c, err := s.kb.MoveCollection(ctx, v, m.GetId(), kb.Placement{CollectionID: m.GetParentId(), SortOrder: int(m.GetSortOrder())}, m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.MoveKbCollectionResponse{Collection: kbCollectionMessage(c)}, nil
	})
}

func (s *kbService) DeleteKbCollection(ctx context.Context, req *connect.Request[appv1.DeleteKbCollectionRequest]) (*connect.Response[appv1.DeleteKbCollectionResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.DeleteKbCollectionRequest) (*appv1.DeleteKbCollectionResponse, error) {
		if err := s.kb.DeleteCollection(ctx, v, m.GetId(), m.GetOpId()); err != nil {
			return nil, err
		}
		return &appv1.DeleteKbCollectionResponse{}, nil
	})
}

func (s *kbService) TrashKbDocument(ctx context.Context, req *connect.Request[appv1.TrashKbDocumentRequest]) (*connect.Response[appv1.TrashKbDocumentResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.TrashKbDocumentRequest) (*appv1.TrashKbDocumentResponse, error) {
		d, err := s.kb.TrashDocument(ctx, v, m.GetId(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.TrashKbDocumentResponse{Document: kbDocumentMessage(d)}, nil
	})
}

func (s *kbService) MarkKbDocumentReviewed(ctx context.Context, req *connect.Request[appv1.MarkKbDocumentReviewedRequest]) (*connect.Response[appv1.MarkKbDocumentReviewedResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.MarkKbDocumentReviewedRequest) (*appv1.MarkKbDocumentReviewedResponse, error) {
		d, err := s.kb.MarkReviewed(ctx, v, m.GetId(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.MarkKbDocumentReviewedResponse{Document: kbDocumentMessage(d)}, nil
	})
}

func (s *kbService) RestoreKbDocument(ctx context.Context, req *connect.Request[appv1.RestoreKbDocumentRequest]) (*connect.Response[appv1.RestoreKbDocumentResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.RestoreKbDocumentRequest) (*appv1.RestoreKbDocumentResponse, error) {
		d, err := s.kb.RestoreFromTrash(ctx, v, m.GetId(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.RestoreKbDocumentResponse{Document: kbDocumentMessage(d)}, nil
	})
}

func (s *kbService) PurgeKbDocument(ctx context.Context, req *connect.Request[appv1.PurgeKbDocumentRequest]) (*connect.Response[appv1.PurgeKbDocumentResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.PurgeKbDocumentRequest) (*appv1.PurgeKbDocumentResponse, error) {
		if err := s.kb.PurgeFromTrash(ctx, v, m.GetId(), m.GetOpId()); err != nil {
			return nil, err
		}
		return &appv1.PurgeKbDocumentResponse{}, nil
	})
}

func (s *kbService) SaveKbFromMessage(ctx context.Context, req *connect.Request[appv1.SaveKbFromMessageRequest]) (*connect.Response[appv1.SaveKbFromMessageResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SaveKbFromMessageRequest) (*appv1.SaveKbFromMessageResponse, error) {
		saved, err := s.kb.SaveFromMessage(ctx, v, kb.SaveMessage{
			ChatID: m.GetChatId(), Seq: m.GetSeq(), File: m.GetFile(), Title: m.GetTitle(), Lang: m.GetLang(),
			Scope: kbScope(m.GetScope()), CollectionID: m.GetCollectionId(), KeepDuplicate: m.GetKeepDuplicate(),
		}, m.GetOpId())
		var dup *kb.DuplicateError
		if errors.As(err, &dup) {
			return &appv1.SaveKbFromMessageResponse{Duplicates: kbFileMessages(dup.Existing)}, nil
		}
		if err != nil {
			return nil, err
		}
		return &appv1.SaveKbFromMessageResponse{Document: kbDocumentMessage(saved.Document), File: kbFileMessage(saved.File)}, nil
	})
}

// ------------------------------------------------------------ files

func (s *kbService) CreateKbUpload(ctx context.Context, req *connect.Request[appv1.CreateKbUploadRequest]) (*connect.Response[appv1.CreateKbUploadResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.CreateKbUploadRequest) (*appv1.CreateKbUploadResponse, error) {
		if s.transfers == nil {
			return nil, kb.ErrFilesOff
		}
		return s.transfers.uploadURL(ctx, v, m)
	})
}

func (s *kbService) GetKbFileUrl(ctx context.Context, req *connect.Request[appv1.GetKbFileUrlRequest]) (*connect.Response[appv1.GetKbFileUrlResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.GetKbFileUrlRequest) (*appv1.GetKbFileUrlResponse, error) {
		if s.transfers == nil {
			return nil, kb.ErrFilesOff
		}
		return s.transfers.downloadURL(ctx, v, m.GetFileId(), m.GetInline())
	})
}

func (s *kbService) GetKbFileText(ctx context.Context, req *connect.Request[appv1.GetKbFileTextRequest]) (*connect.Response[appv1.GetKbFileTextResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.GetKbFileTextRequest) (*appv1.GetKbFileTextResponse, error) {
		ft, err := s.kb.FileText(ctx, v, m.GetFileId())
		if err != nil {
			return nil, err
		}
		out := &appv1.GetKbFileTextResponse{Text: ft.Text}
		if e := ft.Extraction; e != nil {
			out.State = &appv1.KbFileText{State: e.State, Status: e.Status, Missing: e.Missing}
		}
		return out, nil
	})
}

// ------------------------------------------------------------ memory

func (s *kbService) GetKbMemory(ctx context.Context, req *connect.Request[appv1.GetKbMemoryRequest]) (*connect.Response[appv1.GetKbMemoryResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, _ *appv1.GetKbMemoryRequest) (*appv1.GetKbMemoryResponse, error) {
		m, err := s.kb.GetMemory(ctx, v)
		if err != nil {
			return nil, err
		}
		out := &appv1.GetKbMemoryResponse{Paused: m.Paused, Sensitive: m.Sensitive, Topics: make([]*appv1.KbMemoryTopic, len(m.Topics))}
		for i, t := range m.Topics {
			out.Topics[i] = &appv1.KbMemoryTopic{
				Document: kbDocumentMessage(t.Document), Summary: t.Summary, ChatId: t.ChatID, Sensitive: t.Sensitive, Items: int32(t.Items),
				Repo: t.Repo, Machine: t.Machine,
			}
		}
		return out, nil
	})
}

func (s *kbService) SetKbMemorySettings(ctx context.Context, req *connect.Request[appv1.SetKbMemorySettingsRequest]) (*connect.Response[appv1.SetKbMemorySettingsResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SetKbMemorySettingsRequest) (*appv1.SetKbMemorySettingsResponse, error) {
		got, err := s.kb.SetMemorySettings(ctx, v, kb.MemorySettingsChange{Paused: m.Paused, Sensitive: m.Sensitive}, m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.SetKbMemorySettingsResponse{Paused: got.Paused, Sensitive: got.Sensitive}, nil
	})
}

func (s *kbService) UndoKbMemory(ctx context.Context, req *connect.Request[appv1.UndoKbMemoryRequest]) (*connect.Response[appv1.UndoKbMemoryResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.UndoKbMemoryRequest) (*appv1.UndoKbMemoryResponse, error) {
		res, err := s.kb.UndoMemory(ctx, v, m.GetToken(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.UndoKbMemoryResponse{DocumentId: res.DocumentID, Trashed: res.Trashed}, nil
	})
}

func (s *kbService) ForgetKbMemory(ctx context.Context, req *connect.Request[appv1.ForgetKbMemoryRequest]) (*connect.Response[appv1.ForgetKbMemoryResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.ForgetKbMemoryRequest) (*appv1.ForgetKbMemoryResponse, error) {
		n, err := s.kb.ForgetMemory(ctx, v, m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.ForgetKbMemoryResponse{Trashed: int32(n)}, nil
	})
}

func (s *kbService) ListKbMemorySyncMachines(ctx context.Context, req *connect.Request[appv1.ListKbMemorySyncMachinesRequest]) (*connect.Response[appv1.ListKbMemorySyncMachinesResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, _ *appv1.ListKbMemorySyncMachinesRequest) (*appv1.ListKbMemorySyncMachinesResponse, error) {
		list, err := s.kb.MemorySyncMachines(ctx, v)
		if err != nil {
			return nil, err
		}
		out := &appv1.ListKbMemorySyncMachinesResponse{Machines: make([]*appv1.KbMemorySyncMachine, 0, len(list))}
		for _, m := range list {
			out.Machines = append(out.Machines, kbMemorySyncMachinePB(m))
		}
		return out, nil
	})
}

// kbMemorySyncMachinePB is a machine syncing the memory; a stage never
// reported has time 0.
func kbMemorySyncMachinePB(m kb.MemorySyncMachine) *appv1.KbMemorySyncMachine {
	unix := func(t *time.Time) int64 {
		if t == nil {
			return 0
		}
		return t.Unix()
	}
	tools := m.Tools
	if tools == nil {
		tools = []string{}
	}
	return &appv1.KbMemorySyncMachine{
		Machine: m.Machine, Tools: tools, HarvestedAt: unix(m.HarvestedAt), Harvested: int32(m.Harvested),
		RenderedAt: unix(m.RenderedAt), Rendered: int32(m.Rendered), ConsolidatedAt: unix(m.ConsolidatedAt), Changes: int32(m.Changes),
		Error: m.Error, SeenAt: m.SeenAt.Unix(), Lease: m.Lease,
	}
}
