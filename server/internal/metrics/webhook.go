package metrics

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"app.local/server/internal/metrics/reader"
	"app.local/server/internal/ratelimit"
	"app.local/server/internal/sealbox"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// The webhook source (ADR 0036, phase 6): another system posts figures to
// a private URL of the source, POST /hook/m/<webhook id>/<token>, beside
// the chat's incoming webhooks (same nginx location and body limit). The
// token is sealed with package sealbox (purpose "metric webhook token"), so
// the owner can see the URL again; rotating it replaces it at once. A body
// is JSON {"<key>": value, …, "period": "YYYY-MM-DD"} read by the source's
// keys template, or plain text read by its text templates. Requests are
// rate limited like the chat's hooks; bodies that cannot be taken (bad JSON,
// too large) go to webhook_dead_letters for 30 days. Request paths are never
// logged: they carry the token.

// WebhookRoutes are the mux patterns of the endpoint.
var WebhookRoutes = []string{"POST /hook/m/{id}/{token}"}

// WebhookPathPrefix starts every webhook source URL.
const WebhookPathPrefix = "/hook/m/"

// Limits of the webhook endpoint (the chat's hooks' values).
const (
	WebhookBodyMax      = 64 << 10
	deadLetterBodyMax   = 16 << 10
	deadLetterRetention = 30 * 24 * time.Hour
	webhookTimeout      = 15 * time.Second
	webhookIDLen        = 12
	webhookTokenLen     = 32
	webhookTokenPurpose = "metric webhook token"
	maxKeyFields        = 50
)

var (
	limitWebhook     = ratelimit.Rule{Rate: 10, Burst: 100}
	limitDeadLetters = ratelimit.Rule{Rate: 1, Burst: 20}
	webhookIDPattern = regexp.MustCompile(`^[a-z0-9]{12}$`)
	tokenPattern     = regexp.MustCompile(`^[A-Za-z0-9]{32}$`)
)

// WebhookConfig turns webhook sources on.
type WebhookConfig struct {
	// SessionKey (and the previous one while rotating) seal the tokens.
	SessionKey, SessionKeyPrevious []byte
	Limiter                        ratelimit.Limiter
	// PublicOrigin is the chat's web origin: URLs start with it and the
	// endpoint answers only on its host.
	PublicOrigin string
	Logger       *slog.Logger
}

type webhookConfig struct {
	box     *sealbox.Box
	limiter ratelimit.Limiter
	origin  string
	host    string
	logger  *slog.Logger
}

// EnableWebhooks turns webhook sources on; call it before serving.
func (s *Service) EnableWebhooks(cfg WebhookConfig) error {
	if cfg.Limiter == nil || cfg.Logger == nil {
		return errors.New("metrics: webhooks need a limiter and a logger")
	}
	u, err := url.Parse(cfg.PublicOrigin)
	if err != nil || u.Host == "" {
		return errors.New("metrics: webhooks need an absolute public origin")
	}
	var previous [][]byte
	if len(cfg.SessionKeyPrevious) > 0 {
		previous = append(previous, cfg.SessionKeyPrevious)
	}
	box, err := sealbox.New(cfg.SessionKey, webhookTokenPurpose, previous...)
	if err != nil {
		return fmt.Errorf("metrics: webhook tokens: %w", err)
	}
	s.hook = &webhookConfig{box: box, limiter: cfg.Limiter, origin: strings.TrimSuffix(cfg.PublicOrigin, "/"), host: strings.ToLower(u.Host), logger: cfg.Logger}
	return nil
}

func randomString(n int, alphabet string) (string, error) {
	out := make([]byte, n)
	max := big.NewInt(int64(len(alphabet)))
	for i := range out {
		v, err := rand.Int(rand.Reader, max)
		if err != nil {
			return "", fmt.Errorf("metrics: random: %w", err)
		}
		out[i] = alphabet[v.Int64()]
	}
	return string(out), nil
}

func newWebhookCredentials() (string, string, error) {
	id, err := randomString(webhookIDLen, "abcdefghijklmnopqrstuvwxyz0123456789")
	if err != nil {
		return "", "", err
	}
	token, err := randomString(webhookTokenLen, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")
	return id, token, err
}

// webhookAAD binds a sealed token to its webhook id.
func webhookAAD(id string) []byte { return []byte("metric-webhook:" + id) }

func (s *Service) webhookURL(id string, sealed []byte) (string, error) {
	token, err := s.hook.box.Open(sealed, webhookAAD(id))
	if err != nil {
		return "", fmt.Errorf("metrics: open webhook token: %w", err)
	}
	return s.hook.origin + WebhookPathPrefix + id + "/" + string(token), nil
}

// webhookSource loads a webhook source of the owner inside q with its
// sealed token.
func (s *Service) webhookSource(ctx context.Context, q querier, owner, sourceID int64, lock bool) (sourceRow, []byte, error) {
	if s.hook == nil {
		return sourceRow{}, nil, invalid("webhooks are off on this server")
	}
	src, err := ownedSource(ctx, q, owner, sourceID, lock)
	if err != nil {
		return sourceRow{}, nil, err
	}
	if src.Kind != "webhook" {
		return sourceRow{}, nil, invalid("not a webhook source")
	}
	var sealed []byte
	if err := q.QueryRow(ctx, `SELECT secret_sealed FROM metrics.sources WHERE id = $1`, sourceID).Scan(&sealed); err != nil {
		return sourceRow{}, nil, fmt.Errorf("metrics: load webhook: %w", err)
	}
	return src, sealed, nil
}

// WebhookURL returns the private URL of a webhook source of the owner.
func (s *Service) WebhookURL(ctx context.Context, owner, sourceID int64) (Webhook, error) {
	if err := s.check(owner); err != nil {
		return Webhook{}, err
	}
	src, sealed, err := s.webhookSource(ctx, s.pool, owner, sourceID, false)
	if err != nil {
		return Webhook{}, err
	}
	u, err := s.webhookURL(src.WebhookID, sealed)
	return Webhook{URL: u, RotatedAt: src.WebhookRotatedAt}, err
}

// Webhook is the private URL of a webhook source and when it last changed
// (nil if never).
type Webhook struct {
	URL       string
	RotatedAt *time.Time
}

// RotateWebhook gives a webhook source of the owner a new token; the old
// one stops working at once.
func (s *Service) RotateWebhook(ctx context.Context, owner, sourceID int64) (string, error) {
	if err := s.check(owner); err != nil {
		return "", err
	}
	var out string
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		src, _, err := s.webhookSource(ctx, tx, owner, sourceID, true)
		if err != nil {
			return err
		}
		_, token, err := newWebhookCredentials()
		if err != nil {
			return err
		}
		sealed := s.hook.box.Seal([]byte(token), webhookAAD(src.WebhookID))
		if _, err := tx.Exec(ctx, `UPDATE metrics.sources SET secret_sealed = $2, webhook_rotated_at = now() WHERE id = $1`, sourceID, sealed); err != nil {
			return fmt.Errorf("metrics: rotate webhook: %w", err)
		}
		out, err = s.webhookURL(src.WebhookID, sealed)
		return err
	})
	return out, err
}

// KeyField is a value a webhook names in its JSON, with the unit of a
// number sent bare.
type KeyField struct {
	Key  string `json:"key"`
	Unit string `json:"unit"`
}

// keysTemplate is the spec of a keys template.
type keysTemplate struct {
	Fields []KeyField `json:"fields"`
}

var unitWords = map[string]bool{"": true, "%": true, "k": true, "tr": true, "tỷ": true}

// CreateKeysTemplate names the JSON keys a webhook source of the owner
// takes (and their units); a key sent that is not named is left out.
func (s *Service) CreateKeysTemplate(ctx context.Context, owner, sourceID int64, fields []KeyField, opID string) (TemplateInfo, error) {
	if len(fields) == 0 || len(fields) > maxKeyFields {
		return TemplateInfo{}, invalid(fmt.Sprintf("name 1 to %d keys", maxKeyFields))
	}
	seen := map[string]bool{}
	for i, f := range fields {
		f.Unit = canonicalUnit(f.Unit)
		if !reader.ValidKey(f.Key) || seen[f.Key] || f.Key == "period" {
			return TemplateInfo{}, invalid(fmt.Sprintf("key %q must be unique, 1 to 40 of a-z 0-9 _, not period", f.Key))
		}
		if !unitWords[f.Unit] {
			return TemplateInfo{}, invalid("a key's unit is one of %, k, tr, tỷ or none")
		}
		seen[f.Key] = true
		fields[i] = f
	}
	return s.storeTemplate(ctx, owner, sourceID, "keys", keysTemplate{Fields: fields}, opID, func(src sourceRow) error {
		if src.Kind != "webhook" {
			return invalid("keys templates are for webhook sources")
		}
		return nil
	})
}

// ListDeadLetters returns what a webhook source of the owner could not
// take, the newest first (at most 50).
func (s *Service) ListDeadLetters(ctx context.Context, owner, sourceID int64) ([]DeadLetter, error) {
	var out []DeadLetter
	err := s.inSource(ctx, owner, sourceID, false, func(tx pgx.Tx, src sourceRow) error {
		if src.Kind != "webhook" {
			return invalid("not a webhook source")
		}
		rows, err := tx.Query(ctx, `
			SELECT id, received_at, status, reason, detail, content_type, body, truncated FROM metrics.webhook_dead_letters
			WHERE source_id = $1 ORDER BY received_at DESC, id DESC LIMIT 50`, sourceID)
		if err != nil {
			return fmt.Errorf("metrics: dead letters: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (DeadLetter, error) {
			var d DeadLetter
			err := r.Scan(&d.ID, &d.ReceivedAt, &d.Status, &d.Reason, &d.Detail, &d.ContentType, &d.Body, &d.Truncated)
			return d, err
		})
		if err != nil {
			return fmt.Errorf("metrics: dead letters: %w", err)
		}
		return nil
	})
	return out, err
}

// DeadLetter is a request a webhook source could not take.
type DeadLetter struct {
	ID          int64
	ReceivedAt  time.Time
	Status      int
	Reason      string
	Detail      string
	ContentType string
	Body        []byte
	Truncated   bool
}

// pruneDeadLetters drops dead letters past their retention.
func (s *Service) pruneDeadLetters(ctx context.Context) error {
	if _, err := s.pool.Exec(ctx, `DELETE FROM metrics.webhook_dead_letters WHERE received_at < $1`, s.now().Add(-deadLetterRetention)); err != nil {
		return fmt.Errorf("metrics: prune dead letters: %w", err)
	}
	return nil
}

// webhookTarget is the source a request names, once its token matched.
type webhookTarget struct {
	source sourceRow
}

// authenticate returns the active webhook source whose id and token match
// (compared in constant time), nil otherwise.
func (s *Service) authenticate(ctx context.Context, id, token string) (*webhookTarget, error) {
	if !webhookIDPattern.MatchString(id) || !tokenPattern.MatchString(token) {
		return nil, nil
	}
	src, err := scanSource(s.pool.QueryRow(ctx, `
		SELECT `+sourceColumns+` FROM metrics.sources s JOIN metrics.boards b ON b.id = s.board_id
		WHERE s.webhook_id = $1 AND s.kind = 'webhook'`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("metrics: load webhook: %w", err)
	}
	var sealed []byte
	if err := s.pool.QueryRow(ctx, `SELECT secret_sealed FROM metrics.sources WHERE id = $1`, src.ID).Scan(&sealed); err != nil {
		return nil, fmt.Errorf("metrics: load webhook: %w", err)
	}
	want, err := s.hook.box.Open(sealed, webhookAAD(id))
	if err != nil {
		return nil, fmt.Errorf("metrics: open webhook token: %w", err)
	}
	a, b := sha256.Sum256([]byte(token)), sha256.Sum256(want)
	if subtle.ConstantTimeCompare(a[:], b[:]) != 1 {
		return nil, nil
	}
	return &webhookTarget{source: src}, nil
}

func (s *Service) onHost(r *http.Request) bool {
	host := strings.ToLower(r.Host)
	if host == s.hook.host {
		return true
	}
	if h, port, err := net.SplitHostPort(host); err == nil && (port == "443" || port == "80") {
		return h == s.hook.host
	}
	return false
}

func writeHook(w http.ResponseWriter, status int, body map[string]any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	// A constant shape; a failed write only means the caller left.
	_ = json.NewEncoder(w).Encode(body)
}

func hookError(w http.ResponseWriter, status int, reason, detail string) {
	writeHook(w, status, map[string]any{"ok": false, "error": reason, "description": detail})
}

// ServeHTTP is the webhook endpoint of metric sources.
func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.hook == nil || !s.onHost(r) {
		hookError(w, http.StatusNotFound, "hook_not_found", "")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), webhookTimeout)
	defer cancel()
	target, err := s.authenticate(ctx, r.PathValue("id"), r.PathValue("token"))
	if err != nil {
		s.hook.logger.Error("metric webhook lookup failed", "err", err)
		hookError(w, http.StatusServiceUnavailable, "unavailable", "")
		return
	}
	if target == nil {
		hookError(w, http.StatusNotFound, "hook_not_found", "")
		return
	}
	src := target.source
	if src.Paused || src.boardPaused || !s.Enabled(src.ownerID) {
		hookError(w, http.StatusForbidden, "source_paused", "the source or its board is paused")
		return
	}
	if !s.hook.limiter.Allow(limitWebhook, "metrichook:"+src.WebhookID) {
		w.Header().Set("Retry-After", "1")
		hookError(w, http.StatusTooManyRequests, "rate_limited", "too many requests; slow down")
		return
	}
	contentType := r.Header.Get("Content-Type")
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, WebhookBodyMax))
	var tooBig *http.MaxBytesError
	switch {
	case errors.As(err, &tooBig):
		s.deadLetter(ctx, src.ID, contentType, body, true, http.StatusRequestEntityTooLarge, "payload_too_large", "")
		hookError(w, http.StatusRequestEntityTooLarge, "payload_too_large", fmt.Sprintf("the body is larger than %d KiB", WebhookBodyMax>>10))
		return
	case err != nil:
		hookError(w, http.StatusBadRequest, "invalid_payload", "the body could not be read")
		return
	}
	status, values, reason, detail := s.takeWebhook(ctx, src, contentType, body)
	if reason != "" {
		s.deadLetter(ctx, src.ID, contentType, body, false, http.StatusBadRequest, reason, detail)
		hookError(w, http.StatusBadRequest, reason, detail)
		return
	}
	if status == "" {
		hookError(w, http.StatusServiceUnavailable, "unavailable", "")
		return
	}
	writeHook(w, http.StatusOK, map[string]any{"ok": true, "status": status, "values": values})
}

// deadLetter keeps a request the source could not take (its own budget,
// so a flood of bad requests cannot flood the table).
func (s *Service) deadLetter(ctx context.Context, sourceID int64, contentType string, body []byte, truncated bool, status int, reason, detail string) {
	if !s.hook.limiter.Allow(limitDeadLetters, "metrichook-dead:"+strconv.FormatInt(sourceID, 10)) {
		return
	}
	if len(body) > deadLetterBodyMax {
		body, truncated = body[:deadLetterBodyMax], true
	}
	if len(contentType) > 200 {
		contentType = contentType[:200]
	}
	if len(detail) > 300 {
		detail = detail[:300]
	}
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO metrics.webhook_dead_letters (source_id, status, reason, detail, content_type, body, truncated)
		VALUES ($1, $2, $3, $4, $5, $6, $7)`, sourceID, status, reason, detail, contentType, body, truncated); err != nil {
		s.hook.logger.Warn("metric webhook dead letter not kept", "source_id", sourceID, "err", err)
	}
}

// takeWebhook reads a body into the source and returns the item's status
// and how many values it gave; reason is set (with detail) when the body
// cannot be taken at all.
func (s *Service) takeWebhook(ctx context.Context, src sourceRow, contentType string, body []byte) (string, int, string, string) {
	trimmed := strings.TrimSpace(string(body))
	if !utf8.ValidString(trimmed) || trimmed == "" {
		return "", 0, "invalid_payload", "the body must be UTF-8 text or JSON"
	}
	at := s.now()
	digest := sha256.Sum256(body)
	ref, err := randomString(16, "abcdefghijklmnopqrstuvwxyz0123456789")
	if err != nil {
		return "", 0, "", ""
	}
	it := Item{Ref: "wh:" + ref, At: at, Digest: digest[:]}
	isJSON := strings.HasPrefix(trimmed, "{") || strings.Contains(strings.ToLower(contentType), "json")
	var status string
	var count int
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		st, err := loadSourceState(ctx, tx, src.ref())
		if err != nil {
			return err
		}
		if isJSON {
			pre, perr := s.readJSON(ctx, tx, src.ID, []byte(trimmed), at)
			if perr != nil {
				return perr
			}
			it.Preread = pre
		} else {
			it.Text = trimmed
		}
		if err := st.ingest(ctx, tx, it, false); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `
			SELECT r.status, (SELECT count(*) FROM metrics.points p WHERE p.raw_item_id = r.id)::int
			FROM metrics.raw_items r WHERE r.source_id = $1 AND r.external_ref = $2`, src.ID, it.Ref).Scan(&status, &count)
	})
	var bad *payloadError
	if errors.As(err, &bad) {
		return "", 0, "invalid_payload", bad.detail
	}
	if err != nil {
		s.hook.logger.Error("metric webhook reading failed", "source_id", src.ID, "err", err)
		return "", 0, "", ""
	}
	s.Kick()
	return status, count, "", ""
}

type payloadError struct{ detail string }

func (e *payloadError) Error() string { return "invalid payload: " + e.detail }

// readJSON reads a JSON object with the source's keys templates: each key
// named gives a value (a number, or a text with a number in it), "period"
// the period (YYYY-MM-DD, YYYY-MM or a text such as 11/2026).
func (s *Service) readJSON(ctx context.Context, tx pgx.Tx, sourceID int64, body []byte, at time.Time) (*Preread, error) {
	dec := json.NewDecoder(strings.NewReader(string(body)))
	dec.UseNumber()
	var obj map[string]any
	if err := dec.Decode(&obj); err != nil {
		return nil, &payloadError{detail: "the body is not a JSON object"}
	}
	var period *reader.Period
	if raw, ok := obj["period"]; ok {
		text, isText := raw.(string)
		p, ok := parseWebhookPeriod(text, at)
		if !isText || !ok {
			return nil, &payloadError{detail: "period must be YYYY-MM-DD, YYYY-MM or a date such as 30/11/2026"}
		}
		period = &p
	}
	rows, err := tx.Query(ctx, `SELECT id, spec FROM metrics.templates WHERE source_id = $1 AND kind = 'keys' ORDER BY id`, sourceID)
	if err != nil {
		return nil, fmt.Errorf("metrics: load keys: %w", err)
	}
	type keysRow struct {
		id   int64
		spec keysTemplate
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (keysRow, error) {
		var k keysRow
		var raw []byte
		if err := r.Scan(&k.id, &raw); err != nil {
			return k, err
		}
		return k, json.Unmarshal(raw, &k.spec)
	})
	if err != nil {
		return nil, fmt.Errorf("metrics: load keys: %w", err)
	}
	best := &Preread{Result: reader.Result{Status: reader.StatusUnmatched}}
	for _, k := range list {
		res := reader.Result{}
		for _, f := range k.spec.Fields {
			raw, ok := obj[f.Key]
			if !ok {
				res.Missing = append(res.Missing, f.Key)
				continue
			}
			value, unit, ok := jsonNumber(raw, f.Unit)
			if !ok {
				return nil, &payloadError{detail: fmt.Sprintf("%s must be a number", f.Key)}
			}
			res.Values = append(res.Values, reader.Value{Key: f.Key, Value: value, Unit: unit, Period: period})
		}
		if len(res.Values) == 0 {
			continue
		}
		res.Status = reader.StatusRead
		if best.Result.Status != reader.StatusRead || len(res.Values) > len(best.Result.Values) {
			best = &Preread{TemplateID: k.id, Result: res}
		}
	}
	if best.Result.Status != reader.StatusRead {
		// No key the source knows: kept as unmatched (the keys it knows).
		for _, k := range list {
			for _, f := range k.spec.Fields {
				best.Result.Missing = append(best.Result.Missing, f.Key)
			}
		}
	}
	return best, nil
}

// jsonNumber reads a JSON value as a number: a JSON number as written, or
// a text with the Vietnamese rules (its first number and unit).
func jsonNumber(raw any, unit string) (string, string, bool) {
	switch v := raw.(type) {
	case json.Number:
		r, ok := new(big.Rat).SetString(v.String())
		if !ok {
			return "", "", false
		}
		return formatRat(r), unit, true
	case string:
		nums := reader.Numbers(v)
		if len(nums) == 0 {
			return "", "", false
		}
		u := nums[0].Unit
		if u == "" {
			u = unit
		}
		return nums[0].Value, u, true
	default:
		return "", "", false
	}
}

var isoDay = regexp.MustCompile(`^(\d{4})-(\d{2})(?:-(\d{2}))?$`)

func parseWebhookPeriod(text string, at time.Time) (reader.Period, bool) {
	if m := isoDay.FindStringSubmatch(strings.TrimSpace(text)); m != nil {
		y, _ := strconv.Atoi(m[1])
		mo, _ := strconv.Atoi(m[2])
		if mo < 1 || mo > 12 {
			return reader.Period{}, false
		}
		if m[3] == "" {
			return reader.Period{Kind: "month", Year: y, Month: mo, Day: 1}, true
		}
		d, _ := strconv.Atoi(m[3])
		t := time.Date(y, time.Month(mo), d, 0, 0, 0, 0, time.UTC)
		if t.Day() != d || int(t.Month()) != mo {
			return reader.Period{}, false
		}
		return reader.Period{Kind: "day", Year: y, Month: mo, Day: d}, true
	}
	return reader.ParsePeriod(text, at.In(saigon))
}

// ResealWebhookTokens seals every webhook token of a metric source under
// sessionKey, opening it with sessionKey or previousKey (key rotation). A
// token neither opens is counted as unreadable: its source answers 404
// until the owner makes a new URL (RotateWebhook).
func ResealWebhookTokens(ctx context.Context, pool *pgxpool.Pool, sessionKey, previousKey []byte) (sealbox.Count, error) {
	var n sealbox.Count
	var previous [][]byte
	if len(previousKey) > 0 {
		previous = append(previous, previousKey)
	}
	box, err := sealbox.New(sessionKey, webhookTokenPurpose, previous...)
	if err != nil {
		return n, fmt.Errorf("metrics: reseal: %w", err)
	}
	type row struct {
		id        int64
		webhookID string
		sealed    []byte
	}
	rows, err := pool.Query(ctx, `
		SELECT id, webhook_id, secret_sealed FROM metrics.sources WHERE webhook_id IS NOT NULL AND secret_sealed IS NOT NULL ORDER BY id`)
	if err != nil {
		return n, fmt.Errorf("metrics: reseal: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		err := r.Scan(&x.id, &x.webhookID, &x.sealed)
		return x, err
	})
	if err != nil {
		return n, fmt.Errorf("metrics: reseal: %w", err)
	}
	for _, r := range list {
		out, changed, err := box.Reseal(r.sealed, webhookAAD(r.webhookID))
		switch {
		case err != nil:
			n.Unreadable++
		case !changed:
			n.Current++
		default:
			// A rotation meanwhile wins: only the token read is replaced.
			tag, err := pool.Exec(ctx, `UPDATE metrics.sources SET secret_sealed = $3 WHERE id = $1 AND secret_sealed = $2`, r.id, r.sealed, out)
			if err != nil {
				return n, fmt.Errorf("metrics: reseal: %w", err)
			}
			if tag.RowsAffected() == 1 {
				n.Resealed++
			}
		}
	}
	return n, nil
}
