package rpc

import (
	"context"
	"fmt"
	"strings"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/metrics"
	"app.local/server/internal/metrics/sheet"
	"connectrpc.com/connect"
)

// The file, webhook and manual sources of MetricsService (ADR 0036).

var (
	templateKinds = map[string]appv1.MetricTemplateKind{
		"text": appv1.MetricTemplateKind_METRIC_TEMPLATE_KIND_TEXT, "sheet": appv1.MetricTemplateKind_METRIC_TEMPLATE_KIND_SHEET,
		"keys": appv1.MetricTemplateKind_METRIC_TEMPLATE_KIND_KEYS,
	}
	entryKinds = map[string]appv1.MetricEntryKind{
		"value": appv1.MetricEntryKind_METRIC_ENTRY_KIND_VALUE, "note": appv1.MetricEntryKind_METRIC_ENTRY_KIND_NOTE,
		"note_deleted": appv1.MetricEntryKind_METRIC_ENTRY_KIND_NOTE_DELETED,
	}
)

func dateOf(t time.Time) string { return t.In(saigon).Format(time.DateOnly) }

func sheetTemplatePB(t sheet.Template) *appv1.MetricSheetTemplate {
	out := &appv1.MetricSheetTemplate{}
	for _, c := range t.Cells {
		out.Cells = append(out.Cells, &appv1.MetricSheetCell{Key: c.Key, Sheet: c.Sheet, Cell: c.Cell, Unit: c.Unit})
	}
	for _, tb := range t.Tables {
		pb := &appv1.MetricSheetTable{Sheet: tb.Sheet, HeaderRow: int32(tb.HeaderRow), DateHeader: tb.DateHeader}
		for _, c := range tb.Columns {
			pb.Columns = append(pb.Columns, &appv1.MetricSheetColumn{Key: c.Key, Header: c.Header, Unit: c.Unit})
		}
		out.Tables = append(out.Tables, pb)
	}
	return out
}

func sheetTemplate(in *appv1.MetricSheetTemplate) sheet.Template {
	var out sheet.Template
	for _, c := range in.GetCells() {
		out.Cells = append(out.Cells, sheet.CellField{Key: c.GetKey(), Sheet: c.GetSheet(), Cell: c.GetCell(), Unit: c.GetUnit()})
	}
	for _, tb := range in.GetTables() {
		t := sheet.Table{Sheet: tb.GetSheet(), HeaderRow: int(tb.GetHeaderRow()), DateHeader: tb.GetDateHeader()}
		for _, c := range tb.GetColumns() {
			t.Columns = append(t.Columns, sheet.Column{Key: c.GetKey(), Header: c.GetHeader(), Unit: c.GetUnit()})
		}
		out.Tables = append(out.Tables, t)
	}
	return out
}

func fileVersionPB(v metrics.FileVersion) *appv1.MetricFileVersion {
	return &appv1.MetricFileVersion{
		Id: v.ID, FileName: v.FileName, Size: v.Size, UploadedAt: v.UploadedAt.Unix(), Status: rawItemStatuses[v.Status], Missing: v.Missing,
	}
}

// createOtherSource creates a file, webhook or manual source.
func (s *metricsService) createOtherSource(ctx context.Context, userID int64, msg *appv1.CreateMetricSourceRequest) (*appv1.CreateMetricSourceResponse, error) {
	in := metrics.NewSource{BoardID: msg.GetBoardId(), Name: msg.GetName(), SilenceDays: int(msg.GetSilenceDays())}
	switch cfg := msg.GetConfig().(type) {
	case *appv1.CreateMetricSourceRequest_File:
		in.Kind, in.ReadOnNew = "file", cfg.File.GetReadOnNew()
	case *appv1.CreateMetricSourceRequest_Webhook:
		in.Kind = "webhook"
	case *appv1.CreateMetricSourceRequest_Manual:
		in.Kind = "manual"
	default:
		return nil, fmt.Errorf("%w: a source needs a kind", metrics.ErrInvalid)
	}
	src, err := s.metrics.CreateSource(ctx, userID, in, msg.GetOpId())
	if err != nil {
		return nil, err
	}
	out := &appv1.CreateMetricSourceResponse{Source: metricSourcePB(src)}
	if src.Kind == "webhook" {
		hook, err := s.metrics.WebhookURL(ctx, userID, src.ID)
		if err != nil {
			return nil, err
		}
		out.WebhookUrl = hook.URL
	}
	return out, nil
}

func (s *metricsService) AddMetricFileVersion(ctx context.Context, req *connect.Request[appv1.AddMetricFileVersionRequest]) (*connect.Response[appv1.AddMetricFileVersionResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.AddMetricFileVersionRequest) (*appv1.AddMetricFileVersionResponse, error) {
		v, err := s.metrics.AddFileVersion(ctx, userID, msg.GetSourceId(), msg.GetFileId())
		if err != nil {
			return nil, err
		}
		return &appv1.AddMetricFileVersionResponse{Version: fileVersionPB(v)}, nil
	})
}

func (s *metricsService) ListMetricFileVersions(ctx context.Context, req *connect.Request[appv1.ListMetricFileVersionsRequest]) (*connect.Response[appv1.ListMetricFileVersionsResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ListMetricFileVersionsRequest) (*appv1.ListMetricFileVersionsResponse, error) {
		list, err := s.metrics.ListFileVersions(ctx, userID, msg.GetSourceId())
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricFileVersionsResponse{Versions: make([]*appv1.MetricFileVersion, 0, len(list))}
		for _, v := range list {
			out.Versions = append(out.Versions, fileVersionPB(v))
		}
		return out, nil
	})
}

func (s *metricsService) ReadMetricFileVersion(ctx context.Context, req *connect.Request[appv1.ReadMetricFileVersionRequest]) (*connect.Response[appv1.ReadMetricFileVersionResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ReadMetricFileVersionRequest) (*appv1.ReadMetricFileVersionResponse, error) {
		v, err := s.metrics.ReadFileVersion(ctx, userID, msg.GetSourceId(), msg.GetVersionId())
		if err != nil {
			return nil, err
		}
		return &appv1.ReadMetricFileVersionResponse{Version: fileVersionPB(v)}, nil
	})
}

func (s *metricsService) CreateMetricSheetTemplate(ctx context.Context, req *connect.Request[appv1.CreateMetricSheetTemplateRequest]) (*connect.Response[appv1.CreateMetricSheetTemplateResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.CreateMetricSheetTemplateRequest) (*appv1.CreateMetricSheetTemplateResponse, error) {
		t, err := s.metrics.CreateSheetTemplate(ctx, userID, msg.GetSourceId(), sheetTemplate(msg.GetSheet()), msg.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.CreateMetricSheetTemplateResponse{Template: metricTemplatePB(t)}, nil
	})
}

func (s *metricsService) PreviewMetricSheetTemplate(ctx context.Context, req *connect.Request[appv1.PreviewMetricSheetTemplateRequest]) (*connect.Response[appv1.PreviewMetricSheetTemplateResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.PreviewMetricSheetTemplateRequest) (*appv1.PreviewMetricSheetTemplateResponse, error) {
		res, err := s.metrics.PreviewSheet(ctx, userID, msg.GetSourceId(), msg.GetVersionId(), sheetTemplate(msg.GetSheet()))
		if err != nil {
			return nil, err
		}
		out := &appv1.PreviewMetricSheetTemplateResponse{Status: rawItemStatuses[res.Status], Missing: res.Missing}
		for _, v := range res.Values {
			pv := &appv1.MetricSheetValue{Key: v.Key, Value: v.Value, Unit: v.Unit, Cell: v.Cell}
			if v.Period != nil {
				pv.PeriodStart = fmt.Sprintf("%04d-%02d-%02d", v.Period.Year, v.Period.Month, v.Period.Day)
			}
			out.Values = append(out.Values, pv)
		}
		return out, nil
	})
}

func (s *metricsService) GetMetricFileView(ctx context.Context, req *connect.Request[appv1.GetMetricFileViewRequest]) (*connect.Response[appv1.GetMetricFileViewResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.GetMetricFileViewRequest) (*appv1.GetMetricFileViewResponse, error) {
		v, err := s.metrics.GetFileView(ctx, userID, msg.GetSourceId(), msg.GetVersionId(), msg.GetRawItemId(), msg.GetSheet())
		if err != nil {
			return nil, err
		}
		out := &appv1.GetMetricFileViewResponse{
			VersionId: v.VersionID, FileName: v.FileName, UploadedAt: v.UploadedAt.Unix(), Sheets: v.Sheets, Sheet: v.Sheet, Highlight: v.Highlight,
			Rows: make([]*appv1.MetricFileViewRow, 0, len(v.Rows)),
		}
		for _, r := range v.Rows {
			out.Rows = append(out.Rows, &appv1.MetricFileViewRow{Cells: r})
		}
		return out, nil
	})
}

func (s *metricsService) GetMetricWebhook(ctx context.Context, req *connect.Request[appv1.GetMetricWebhookRequest]) (*connect.Response[appv1.GetMetricWebhookResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.GetMetricWebhookRequest) (*appv1.GetMetricWebhookResponse, error) {
		hook, err := s.metrics.WebhookURL(ctx, userID, msg.GetSourceId())
		if err != nil {
			return nil, err
		}
		return &appv1.GetMetricWebhookResponse{Url: hook.URL, RotatedAt: unixOrZero(derefTime(hook.RotatedAt))}, nil
	})
}

func (s *metricsService) RotateMetricWebhook(ctx context.Context, req *connect.Request[appv1.RotateMetricWebhookRequest]) (*connect.Response[appv1.RotateMetricWebhookResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.RotateMetricWebhookRequest) (*appv1.RotateMetricWebhookResponse, error) {
		url, err := s.metrics.RotateWebhook(ctx, userID, msg.GetSourceId())
		if err != nil {
			return nil, err
		}
		return &appv1.RotateMetricWebhookResponse{Url: url}, nil
	})
}

func (s *metricsService) CreateMetricKeysTemplate(ctx context.Context, req *connect.Request[appv1.CreateMetricKeysTemplateRequest]) (*connect.Response[appv1.CreateMetricKeysTemplateResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.CreateMetricKeysTemplateRequest) (*appv1.CreateMetricKeysTemplateResponse, error) {
		fields := make([]metrics.KeyField, 0, len(msg.GetFields()))
		for _, f := range msg.GetFields() {
			fields = append(fields, metrics.KeyField{Key: f.GetKey(), Unit: f.GetUnit()})
		}
		t, err := s.metrics.CreateKeysTemplate(ctx, userID, msg.GetSourceId(), fields, msg.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.CreateMetricKeysTemplateResponse{Template: metricTemplatePB(t)}, nil
	})
}

func (s *metricsService) CreateMetricTextTemplate(ctx context.Context, req *connect.Request[appv1.CreateMetricTextTemplateRequest]) (*connect.Response[appv1.CreateMetricTextTemplateResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.CreateMetricTextTemplateRequest) (*appv1.CreateMetricTextTemplateResponse, error) {
		t, err := s.metrics.CreateTextTemplate(ctx, userID, msg.GetSourceId(), msg.GetSample(), readerMarks(msg.GetMarks()), msg.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.CreateMetricTextTemplateResponse{Template: metricTemplatePB(t)}, nil
	})
}

func (s *metricsService) PreviewMetricTextTemplate(ctx context.Context, req *connect.Request[appv1.PreviewMetricTextTemplateRequest]) (*connect.Response[appv1.PreviewMetricTextTemplateResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.PreviewMetricTextTemplateRequest) (*appv1.PreviewMetricTextTemplateResponse, error) {
		res, err := s.metrics.PreviewText(ctx, userID, msg.GetSourceId(), msg.GetSample(), readerMarks(msg.GetMarks()))
		if err != nil {
			return nil, err
		}
		out := &appv1.PreviewMetricTextTemplateResponse{Status: rawItemStatuses[res.Status], MissingAnchors: res.Missing}
		for _, v := range res.Values {
			pv := &appv1.MetricPreviewValue{Key: v.Key, Value: v.Value, Unit: v.Unit}
			if v.Period != nil {
				pv.HeadingPeriodStart = fmt.Sprintf("%04d-%02d-%02d", v.Period.Year, v.Period.Month, v.Period.Day)
			}
			out.Values = append(out.Values, pv)
		}
		return out, nil
	})
}

func (s *metricsService) ListMetricWebhookDeadLetters(ctx context.Context, req *connect.Request[appv1.ListMetricWebhookDeadLettersRequest]) (*connect.Response[appv1.ListMetricWebhookDeadLettersResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ListMetricWebhookDeadLettersRequest) (*appv1.ListMetricWebhookDeadLettersResponse, error) {
		list, err := s.metrics.ListDeadLetters(ctx, userID, msg.GetSourceId())
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricWebhookDeadLettersResponse{DeadLetters: make([]*appv1.MetricWebhookDeadLetter, 0, len(list))}
		for _, d := range list {
			out.DeadLetters = append(out.DeadLetters, &appv1.MetricWebhookDeadLetter{
				Id: d.ID, ReceivedAt: d.ReceivedAt.Unix(), Status: int32(d.Status), Reason: d.Reason, Detail: d.Detail,
				ContentType: d.ContentType, Body: strings.ToValidUTF8(string(d.Body), "\uFFFD"), Truncated: d.Truncated,
			})
		}
		return out, nil
	})
}

func metricNotePB(n metrics.Note) *appv1.MetricNote {
	return &appv1.MetricNote{
		Id: n.ID, SourceId: n.SourceID, MetricId: n.MetricID, PeriodStart: dateOf(n.PeriodStart), Text: n.Text, CreatedAt: n.CreatedAt.Unix(),
	}
}

func (s *metricsService) AddMetricNote(ctx context.Context, req *connect.Request[appv1.AddMetricNoteRequest]) (*connect.Response[appv1.AddMetricNoteResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.AddMetricNoteRequest) (*appv1.AddMetricNoteResponse, error) {
		day, err := parseDate(msg.GetDate())
		if err != nil {
			return nil, err
		}
		if day.IsZero() {
			return nil, fmt.Errorf("%w: a date is required", metrics.ErrInvalid)
		}
		n, err := s.metrics.AddNote(ctx, userID, msg.GetSourceId(), msg.GetMetricId(), day, msg.GetText())
		if err != nil {
			return nil, err
		}
		return &appv1.AddMetricNoteResponse{Note: metricNotePB(n)}, nil
	})
}

func (s *metricsService) DeleteMetricNote(ctx context.Context, req *connect.Request[appv1.DeleteMetricNoteRequest]) (*connect.Response[appv1.DeleteMetricNoteResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.DeleteMetricNoteRequest) (*appv1.DeleteMetricNoteResponse, error) {
		if err := s.metrics.DeleteNote(ctx, userID, msg.GetNoteId()); err != nil {
			return nil, err
		}
		return &appv1.DeleteMetricNoteResponse{}, nil
	})
}

func (s *metricsService) ListMetricNotes(ctx context.Context, req *connect.Request[appv1.ListMetricNotesRequest]) (*connect.Response[appv1.ListMetricNotesResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ListMetricNotesRequest) (*appv1.ListMetricNotesResponse, error) {
		list, err := s.metrics.ListNotes(ctx, userID, msg.GetBoardId())
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricNotesResponse{Notes: make([]*appv1.MetricNote, 0, len(list))}
		for _, n := range list {
			out.Notes = append(out.Notes, metricNotePB(n))
		}
		return out, nil
	})
}

func (s *metricsService) ListMetricEntries(ctx context.Context, req *connect.Request[appv1.ListMetricEntriesRequest]) (*connect.Response[appv1.ListMetricEntriesResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ListMetricEntriesRequest) (*appv1.ListMetricEntriesResponse, error) {
		list, err := s.metrics.ListEntries(ctx, userID, msg.GetBoardId())
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricEntriesResponse{Entries: make([]*appv1.MetricEntry, 0, len(list))}
		for _, e := range list {
			out.Entries = append(out.Entries, &appv1.MetricEntry{
				Id: e.ID, SourceId: e.SourceID, MetricId: e.MetricID, PeriodStart: dateOf(e.PeriodStart), Kind: entryKinds[e.Kind],
				Value: e.Value, NoteId: e.NoteID, At: e.At.Unix(),
			})
		}
		return out, nil
	})
}
