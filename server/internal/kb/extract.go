package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"golang.org/x/text/unicode/norm"
)

// Text extraction of stored files. A file's text is extracted by Apache
// Tika on the server, one file at a time, through a queue in the database:
// the original stays downloadable whatever happens. Office files are
// rewritten to their visible content first (extract_office.go); Markdown is
// read as it is, without its HTML comments.
//
// Tika is not trusted to say how it went: its /rmeta answer is read for
// exceptions and the write limit, and a 200 with an exception is partial at
// best. Its error texts may quote the document, so they are never logged or
// kept. A file whose extraction timed out or ended with the parser gone is
// never sent again on its own, and after such a file nothing is sent until
// the parser had time to restart.

// Extraction statuses.
const (
	ExtractComplete       = "complete"
	ExtractPartial        = "partial"
	ExtractNoText         = "no-text"
	ExtractOCRUnavailable = "ocr-unavailable"
	ExtractEncrypted      = "encrypted"
	ExtractCorrupt        = "corrupt"
	ExtractTimeout        = "timeout"
	ExtractTooComplex     = "too-complex"
	ExtractParserCrashed  = "parser-crashed"
	ExtractUnavailable    = "unavailable"
)

// Bounds of an extraction.
const (
	// maxExtractedChars bounds the text kept of one file; past it the text
	// is partial ("too-long").
	maxExtractedChars = 2_000_000
	// tikaWriteLimit is the characters Tika writes at most.
	tikaWriteLimit = 8_000_000
	// maxTikaResponse bounds Tika's answer.
	maxTikaResponse = 24 << 20
	// maxExtractAttempts: a file still running after this many starts (the
	// process stopped while the parser had it) is failed, not sent again.
	maxExtractAttempts = 2
	// extractRetryAfter is when a file Tika could not take is tried again.
	extractRetryAfter = time.Minute
	// tikaCooldown is the pause after a timeout or a crash: Tika may still
	// work on the file, or be restarting.
	tikaCooldown = time.Minute
	// extractPoll is how often an idle queue is looked at.
	extractPoll        = 5 * time.Second
	defaultTikaTimeout = 2 * time.Minute
)

// ExtractConfig is the Tika the knowledge base sends files to.
type ExtractConfig struct {
	// TikaURL is http on the loopback (Tika has no network of its own).
	TikaURL string
	// Timeout bounds one file, sending and reading included.
	Timeout time.Duration
	// Client is the HTTP client (tests); nil is a client without proxy.
	Client *http.Client
}

type extractor struct {
	base    *url.URL
	timeout time.Duration
	client  *http.Client
}

// EnableExtraction connects Tika. It is called once, before RunExtraction;
// without it uploaded files are kept and their text is not extracted.
func (s *Service) EnableExtraction(cfg ExtractConfig) error {
	u, err := url.Parse(cfg.TikaURL)
	if err != nil || u.Scheme != "http" || u.Host == "" || u.User != nil || (u.Path != "" && u.Path != "/") {
		return errors.New("kb: the Tika URL must be http://host:port")
	}
	ip := net.ParseIP(u.Hostname())
	if u.Hostname() != "localhost" && (ip == nil || !ip.IsLoopback()) {
		return errors.New("kb: Tika must be on the loopback")
	}
	u.Path = ""
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = defaultTikaTimeout
	}
	client := cfg.Client
	if client == nil {
		client = &http.Client{Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true}}
	}
	s.extract = &extractor{base: u, timeout: timeout, client: client}
	return nil
}

// queueExtraction queues the text extraction of a stored file, in the
// transaction that stores it.
func (s *Service) queueExtraction(ctx context.Context, tx pgx.Tx, f FileInfo) error {
	if _, err := tx.Exec(ctx, `INSERT INTO kb.extractions (file_id, created_at, not_before) VALUES ($1, $2, $2)
		ON CONFLICT (file_id) DO NOTHING`, f.ID, s.now()); err != nil {
		return fmt.Errorf("kb: queue extraction: %w", err)
	}
	return nil
}

// extractJob is a claimed file.
type extractJob struct {
	fileID, documentID, key, name string
	attempts                      int
}

// extractResult is how one file went.
type extractResult struct {
	status  string
	missing []string
	text    string
}

// RunExtraction extracts the queued files one at a time until ctx ends.
// While the switch refuses writes it waits and tries again.
func (s *Service) RunExtraction(ctx context.Context, logger *slog.Logger) {
	if s.extract == nil {
		return
	}
	for {
		worked, pause, err := s.extractNext(ctx)
		switch {
		case errors.Is(err, ErrClosed):
			logger.Debug("knowledge base extraction skipped: closed", "err", err)
		case err != nil:
			if ctx.Err() == nil {
				logger.Error("knowledge base extraction failed", "err", err)
			}
		}
		wait := extractPoll
		if worked && err == nil {
			wait = 0
		}
		wait = max(wait, pause)
		if wait > 0 {
			select {
			case <-ctx.Done():
				return
			case <-time.After(wait):
			}
		} else if ctx.Err() != nil {
			return
		}
	}
}

// ExtractNext extracts the next queued file, if any; it reports whether it
// took one. RunExtraction loops over it.
func (s *Service) ExtractNext(ctx context.Context) (bool, error) {
	worked, _, err := s.extractNext(ctx)
	return worked, err
}

func (s *Service) extractNext(ctx context.Context) (worked bool, pause time.Duration, err error) {
	if s.extract == nil {
		return false, 0, nil
	}
	fs, err := s.fileStore()
	if err != nil {
		return false, 0, nil
	}
	job, ok, err := s.claimExtraction(ctx)
	if err != nil || !ok {
		return false, 0, err
	}
	res := s.extractFile(ctx, fs, job)
	if err := s.finishExtraction(ctx, job, res); err != nil {
		return true, 0, err
	}
	if res.status == ExtractTimeout || res.status == ExtractParserCrashed {
		pause = tikaCooldown
	}
	return true, pause, nil
}

// claimExtraction marks the next file running and commits that before the
// file is sent anywhere, so a stop in the middle is counted at the next
// start. A file found running from before is failed once it reached
// maxExtractAttempts.
func (s *Service) claimExtraction(ctx context.Context) (extractJob, bool, error) {
	var job extractJob
	found := false
	err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
		now := s.now()
		var state string
		err := tx.QueryRow(ctx, `
			SELECT e.file_id::text, coalesce(f.document_id::text, ''), f.object_key, f.original_name, e.attempts, e.state
			FROM kb.extractions e JOIN kb.files f ON f.id = e.file_id AND f.state = 'ready' AND f.tenant_id = $1
			WHERE (e.state = 'queued' AND e.not_before <= $2) OR (e.state = 'running' AND e.started_at < $3)
			ORDER BY e.not_before, e.file_id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`,
			s.tenantID, now, now.Add(-2*s.extract.timeout)).Scan(&job.fileID, &job.documentID, &job.key, &job.name, &job.attempts, &state)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("kb: claim extraction: %w", err)
		}
		if state == "running" && job.attempts >= maxExtractAttempts {
			_, err := tx.Exec(ctx, `UPDATE kb.extractions SET state = 'failed', status = 'parser-crashed', finished_at = $2 WHERE file_id = $1`,
				job.fileID, now)
			if err != nil {
				return fmt.Errorf("kb: fail extraction: %w", err)
			}
			return nil
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.extractions SET state = 'running', attempts = attempts + 1, started_at = $2 WHERE file_id = $1`,
			job.fileID, now); err != nil {
			return fmt.Errorf("kb: claim extraction: %w", err)
		}
		job.attempts++
		found = true
		return nil
	})
	return job, found, err
}

// finishExtraction stores how the file went and indexes its document again
// with the text.
func (s *Service) finishExtraction(ctx context.Context, job extractJob, res extractResult) error {
	return s.write(ctx, OpContent, func(tx pgx.Tx) error {
		now := s.now()
		var err error
		switch res.status {
		case ExtractUnavailable:
			// Tika never had the file: not an attempt.
			_, err = tx.Exec(ctx, `UPDATE kb.extractions SET state = 'queued', status = 'unavailable', attempts = greatest(attempts - 1, 0),
				not_before = $2 WHERE file_id = $1 AND state = 'running'`, job.fileID, now.Add(extractRetryAfter))
		case ExtractComplete, ExtractPartial, ExtractNoText:
			var text any
			if res.text != "" {
				text = res.text
			}
			_, err = tx.Exec(ctx, `UPDATE kb.extractions SET state = 'done', status = $2, missing = $3, text = $4, finished_at = $5
				WHERE file_id = $1 AND state = 'running'`, job.fileID, res.status, nonNil(res.missing), text, now)
		default:
			_, err = tx.Exec(ctx, `UPDATE kb.extractions SET state = 'failed', status = $2, missing = $3, text = NULL, finished_at = $4
				WHERE file_id = $1 AND state = 'running'`, job.fileID, res.status, nonNil(res.missing), now)
		}
		if err != nil {
			return fmt.Errorf("kb: finish extraction: %w", err)
		}
		if job.documentID == "" {
			return nil
		}
		return s.reindex(ctx, tx, job.documentID)
	})
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// extractFile reads the visible text of a claimed file.
func (s *Service) extractFile(ctx context.Context, fs *fileStore, job extractJob) extractResult {
	kind := kindOfName(job.name)
	if kind == "" {
		return extractResult{status: ExtractCorrupt}
	}
	body, err := fs.objects.Get(ctx, job.key, 0, -1)
	if err != nil {
		return extractResult{status: ExtractUnavailable}
	}
	sp, err := fs.spool(body)
	_ = body.Close()
	if err != nil {
		return extractResult{status: ExtractUnavailable}
	}
	defer sp.remove()
	if kind == KindMD {
		return markdownText(sp.file, sp.size)
	}
	if err := checkContent(sp.file, sp.size, kind); err != nil {
		return extractResult{status: statusOfCheck(err)}
	}
	send, size := io.ReaderAt(sp.file), sp.size
	var missing []string
	if kind == KindDOCX || kind == KindXLSX || kind == KindPPTX {
		clean, err := os.CreateTemp(fs.tempDir, "kb-visible-*")
		if err != nil {
			return extractResult{status: ExtractUnavailable}
		}
		defer func() { _ = clean.Close(); _ = os.Remove(clean.Name()) }()
		missing, err = sanitizeOffice(sp.file, sp.size, kind, clean)
		if err != nil {
			return extractResult{status: statusOfCheck(err)}
		}
		st, err := clean.Stat()
		if err != nil {
			return extractResult{status: ExtractUnavailable}
		}
		send, size = clean, st.Size()
	}
	res := s.extract.tika(ctx, io.NewSectionReader(send, 0, size), size, mimeOf[kind], kind)
	res.missing = append(res.missing, missing...)
	if len(missing) > 0 && res.status == ExtractComplete {
		res.status = ExtractPartial
	}
	return res
}

// statusOfCheck is the status of a file the checks before Tika refused.
func statusOfCheck(err error) string {
	switch {
	case errors.Is(err, ErrEncrypted):
		return ExtractEncrypted
	case errors.Is(err, ErrUnsafeArchive):
		return ExtractTooComplex
	}
	return ExtractCorrupt
}

var htmlComment = regexp.MustCompile(`(?s)<!--.*?-->`)

// markdownText is the text of a Markdown file: what it shows, so not its
// HTML comments.
func markdownText(r io.ReaderAt, size int64) extractResult {
	if err := checkText(io.NewSectionReader(r, 0, size)); err != nil {
		return extractResult{status: ExtractCorrupt}
	}
	b, err := io.ReadAll(io.NewSectionReader(r, 0, min(size, maxExtractedChars*4)))
	if err != nil {
		return extractResult{status: ExtractUnavailable}
	}
	return finalText(htmlComment.ReplaceAllString(string(b), ""), nil)
}

// finalText cleans extracted text and gives its status.
func finalText(text string, missing []string) extractResult {
	text = norm.NFC.String(strings.ToValidUTF8(text, ""))
	text = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' {
			return r
		}
		if unicode.IsControl(r) || r == 0xFEFF {
			return -1
		}
		return r
	}, text)
	text = strings.TrimSpace(blankRuns.ReplaceAllString(strings.ReplaceAll(text, "\r", ""), "\n\n"))
	res := extractResult{status: ExtractComplete, missing: missing}
	if utf8.RuneCountInString(text) > maxExtractedChars {
		text = string([]rune(text)[:maxExtractedChars])
		res.missing = append(res.missing, "too-long")
	}
	res.text = text
	switch {
	case text == "":
		res.status = ExtractNoText
	case len(res.missing) > 0:
		res.status = ExtractPartial
	}
	return res
}

// tika sends one file to /rmeta/text and reads what came back.
func (x *extractor) tika(ctx context.Context, body io.Reader, size int64, mime string, kind FileKind) extractResult {
	ctx, cancel := context.WithTimeout(ctx, x.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, x.base.JoinPath("rmeta", "text").String(), body)
	if err != nil {
		return extractResult{status: ExtractUnavailable}
	}
	req.ContentLength = size
	req.Header.Set("Content-Type", mime)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("writeLimit", fmt.Sprint(tikaWriteLimit))
	// Embedded files are not read: what they hold cannot be told visible.
	req.Header.Set("maxEmbeddedResources", "0")
	if kind == KindPDF {
		// Comments (annotations) of a PDF are not its text.
		req.Header.Set("X-Tika-PDFextractAnnotationText", "false")
	}
	resp, err := x.client.Do(req)
	if err != nil {
		return extractResult{status: transportStatus(ctx, err, false)}
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxTikaResponse+1))
	if err != nil {
		return extractResult{status: transportStatus(ctx, err, true)}
	}
	if len(raw) > maxTikaResponse {
		return extractResult{status: ExtractTooComplex}
	}
	switch {
	case resp.StatusCode == http.StatusOK:
	case resp.StatusCode == http.StatusUnprocessableEntity:
		if strings.Contains(string(raw), "Encrypted") {
			return extractResult{status: ExtractEncrypted}
		}
		return extractResult{status: ExtractCorrupt}
	case resp.StatusCode == http.StatusUnsupportedMediaType:
		return extractResult{status: ExtractCorrupt}
	case resp.StatusCode == http.StatusServiceUnavailable || resp.StatusCode == http.StatusTooManyRequests:
		return extractResult{status: ExtractUnavailable}
	default:
		// A 500 is what an out-of-memory parser answers.
		return extractResult{status: ExtractParserCrashed}
	}
	return readRmeta(raw)
}

// transportStatus tells a Tika that never took the file (unavailable,
// tried again) from one that took it and stopped (timeout or crash, never
// sent again).
func transportStatus(ctx context.Context, err error, sent bool) string {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return ExtractTimeout
	}
	var op *net.OpError
	if !sent && errors.As(err, &op) && op.Op == "dial" {
		return ExtractUnavailable
	}
	return ExtractParserCrashed
}

// readRmeta reads the /rmeta answer: the text of the file (and of any
// embedded part Tika still returned) and the exceptions it reports.
func readRmeta(raw []byte) extractResult {
	var parts []map[string]any
	if err := json.Unmarshal(raw, &parts); err != nil || len(parts) == 0 {
		return extractResult{status: ExtractCorrupt}
	}
	var text strings.Builder
	var missing []string
	encrypted, container := false, false
	for i, p := range parts {
		if c, ok := p["X-TIKA:content"].(string); ok {
			if text.Len() > 0 {
				text.WriteString("\n\n")
			}
			text.WriteString(c)
		}
		for k, v := range p {
			if !strings.HasPrefix(k, "X-TIKA:EXCEPTION:") {
				continue
			}
			name := strings.TrimPrefix(k, "X-TIKA:EXCEPTION:")
			switch name {
			case "write_limit_reached":
				if v == true || v == "true" {
					missing = append(missing, "write-limit")
				}
			case "container_exception":
				if i == 0 {
					container = true
					if s, ok := v.(string); ok && strings.Contains(s, "Encrypted") {
						encrypted = true
					}
				} else {
					missing = append(missing, "embedded")
				}
			case "embedded_resource_limit_reached":
				missing = append(missing, "embedded")
			default:
				missing = append(missing, "parse-warning")
			}
		}
	}
	if encrypted {
		return extractResult{status: ExtractEncrypted}
	}
	if container {
		missing = append(missing, "parse-error")
	}
	res := finalText(text.String(), missing)
	if container && res.status == ExtractNoText {
		res.status = ExtractCorrupt
	}
	return res
}
