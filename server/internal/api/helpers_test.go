package api_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/api"
	"app.local/server/internal/auth"
	"app.local/server/internal/auth/idptest"
	"app.local/server/internal/config"
	"app.local/server/internal/logging/redact"
	"app.local/server/internal/store"
	"app.local/server/internal/store/testdb"
	"connectrpc.com/connect"
)

const (
	clientID     = "chat-web"
	clientSecret = "test-client-secret"
	tenantID     = "primary"
)

func TestMain(m *testing.M) {
	os.Exit(testdb.Main(m))
}

// env is one chat server (TLS, so Secure cookies flow) wired to a fake IdP
// and a fresh database.
type env struct {
	srv   *httptest.Server
	idp   *idptest.Provider
	app   *api.App
	store *store.Store
	logs  *syncBuffer // everything the server logged
}

// syncBuffer is a bytes.Buffer safe for the concurrent writes of a logger.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func newEnv(t *testing.T, mods ...func(*config.Config, *api.Options)) *env {
	t.Helper()
	return newEnvWith(t, nil, mods...)
}

// newEnvWith is newEnv with prepare run on the fresh database before the
// server starts (nil: nothing).
func newEnvWith(t *testing.T, prepare func(*store.Store), mods ...func(*config.Config, *api.Options)) *env {
	t.Helper()
	ctx := context.Background()
	st := testdb.Open(t)
	if err := st.EnsureTenant(ctx, tenantID, "hoandat.com", "hoandat.com"); err != nil {
		t.Fatal(err)
	}
	if prepare != nil {
		prepare(st)
	}
	idp := idptest.New(t, clientID, clientSecret)
	srv := httptest.NewUnstartedServer(nil)
	srv.StartTLS()
	t.Cleanup(srv.Close)
	public, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		Env:              config.EnvProduction,
		ListenAddr:       config.DefaultListenAddr,
		PublicURL:        public,
		OIDCIssuer:       idp.Issuer(),
		OIDCClientID:     clientID,
		OIDCClientSecret: clientSecret,
		SessionKey:       bytes.Repeat([]byte{42}, 32),
		TenantID:         tenantID,
		TenantDomain:     "hoandat.com",
	}
	opts := api.Options{LinkPreviewAllow: e2eAllow}
	for _, mod := range mods {
		mod(&cfg, &opts)
	}
	logs := &syncBuffer{}
	// The server logs through the same redaction as in production; the scan
	// runs after Shutdown (cleanups run last-registered first).
	logger := slog.New(slog.NewTextHandler(io.MultiWriter(t.Output(), logs), redact.HandlerOptions(slog.LevelInfo)))
	t.Cleanup(func() { scanLogs(t, logs.String()) })
	app, err := api.New(ctx, cfg, st, idp.Server.Client(), logger, opts)
	if err != nil {
		t.Fatal(err)
	}
	// Background work must finish before the store closes.
	t.Cleanup(app.Shutdown)
	if err := app.IdP.Discover(ctx); err != nil {
		t.Fatal(err)
	}
	srv.Config.Handler = app.Handler
	return &env{srv: srv, idp: idp, app: app, store: st, logs: logs}
}

// leaks are the secrets and personal data the test flows hand the server:
// the client secret, the fake IdP's tokens, codes and accounts, bot tokens,
// webhook secrets and incoming hook URLs.
var leaks = []*regexp.Regexp{
	regexp.MustCompile(regexp.QuoteMeta(clientSecret)),
	regexp.MustCompile(`\b(rt|at)-[A-Za-z0-9_-]{8,}`),
	regexp.MustCompile(`eyJ[A-Za-z0-9_-]+\.`),
	regexp.MustCompile(`(?i)[?&\s](code|state|token)=[^\[&\s]`),
	regexp.MustCompile(`[A-Za-z0-9._%+-]+@example\.(com|test)`),
	regexp.MustCompile(`\b[1-9][0-9]*:[A-Za-z0-9_-]{35,}`),
	regexp.MustCompile(`/hook/[^/\s"]+/[^\[/\s"]`),
	regexp.MustCompile(`console_secret`),
}

// scanLogs fails t when the server logged any of the leaks: every flow the
// api tests drive (sign-in, refresh, logout, back-channel logout, Bot API,
// bot webhooks, incoming hooks) is checked this way.
func scanLogs(t *testing.T, logs string) {
	t.Helper()
	for _, l := range leaked(logs) {
		t.Errorf("the server logged a secret or personal data:\n%s", l)
	}
}

// leaked returns the lines of logs that hold one of the leaks.
func leaked(logs string) []string {
	var out []string
	for l := range strings.Lines(logs) {
		for _, re := range leaks {
			if re.MatchString(l) {
				out = append(out, l)
				break
			}
		}
	}
	return out
}

// The scan finds each kind of leak. Shaped secrets are also hidden by the
// production redaction; an opaque one (a client secret, a refresh token or a
// webhook secret alone in the text) has no shape to find, so only its key
// or this scan keeps it out of the logs.
func TestLogScanAndRedaction(t *testing.T) {
	shaped := []string{
		"logout token eyJhbGciOiJFUzI1NiJ9.eyJzaWQiOiIxIn0.c2ln\n",
		"GET /auth/callback?code=abc&state=def\n",
		"signed in tester@example.com\n",
		"bot token 7:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-xy\n",
		`Post "https://chat.example/hook/h1/s3cret" failed` + "\n",
	}
	opaque := []string{
		"exchange failed: invalid_client " + clientSecret + "\n",
		"refresh rt-AbCdEfGhIjKl rejected\n",
		"webhook secret console_secret\n",
	}
	for _, l := range append(shaped, opaque...) {
		if len(leaked(l)) != 1 {
			t.Errorf("the scan misses %q", l)
		}
	}
	for _, l := range shaped {
		if got := leaked(redact.String(l)); len(got) != 0 {
			t.Errorf("redaction leaves %q", got)
		}
	}
}

// browser returns an HTTP client with its own cookie jar that trusts the
// test server's certificate and follows redirects.
func (e *env) browser(t *testing.T) *http.Client {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	// srv.Client() is shared; copy its TLS-trusting transport only.
	return &http.Client{Transport: e.srv.Client().Transport, Jar: jar}
}

// noRedirect returns a copy of c that stops at the first redirect.
func noRedirect(c *http.Client) *http.Client {
	cp := *c
	cp.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &cp
}

func readBody(t *testing.T, resp *http.Response) string {
	t.Helper()
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// signIn runs the whole web sign-in with the fake IdP's current account and
// returns the final (callback) response body.
func (e *env) signIn(t *testing.T, c *http.Client, query string) (*http.Response, string) {
	t.Helper()
	resp, err := c.Get(e.srv.URL + "/auth/login" + query)
	if err != nil {
		t.Fatal(err)
	}
	return resp, readBody(t, resp)
}

func (e *env) mustSignIn(t *testing.T, c *http.Client) {
	t.Helper()
	resp, body := e.signIn(t, c, "?locale=vi")
	if resp.StatusCode != http.StatusOK || !strings.Contains(body, `http-equiv="refresh"`) {
		t.Fatalf("sign-in: status %d body %q", resp.StatusCode, body)
	}
}

func (e *env) cookie(t *testing.T, c *http.Client, name string) *http.Cookie {
	t.Helper()
	u, _ := url.Parse(e.srv.URL)
	for _, ck := range c.Jar.Cookies(u) {
		if ck.Name == name {
			return ck
		}
	}
	return nil
}

// postLogout posts /auth/logout from browser c with the server's origin and
// returns the redirect target.
func (e *env) postLogout(t *testing.T, c *http.Client) string {
	t.Helper()
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, e.srv.URL+"/auth/logout", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", e.srv.URL)
	resp, err := noRedirect(c).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusSeeOther {
		t.Fatalf("logout status %d", resp.StatusCode)
	}
	return resp.Header.Get("Location")
}

// withOrigin sets the Origin header of every client call.
func withOrigin(origin string) connect.ClientOption {
	return connect.WithInterceptors(connect.UnaryInterceptorFunc(func(next connect.UnaryFunc) connect.UnaryFunc {
		return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
			if origin != "" {
				req.Header().Set("Origin", origin)
			}
			return next(ctx, req)
		}
	}))
}

type clients struct {
	auth   appv1connect.AuthServiceClient
	users  appv1connect.UsersServiceClient
	config appv1connect.ConfigServiceClient
	// browser is the HTTP client whose cookie jar holds the web session;
	// nil for native clients.
	browser *http.Client
}

func (e *env) rpc(c *http.Client, origin string) clients {
	base := e.srv.URL + "/rpc"
	opt := withOrigin(origin)
	return clients{
		browser: c,
		auth:    appv1connect.NewAuthServiceClient(c, base, opt),
		users:   appv1connect.NewUsersServiceClient(c, base, opt),
		config:  appv1connect.NewConfigServiceClient(c, base, opt),
	}
}

// signedIn returns RPC clients for a browser signed in as the IdP's current
// account, sending the server's own origin.
func (e *env) signedIn(t *testing.T) (clients, *http.Client) {
	t.Helper()
	c := e.browser(t)
	e.mustSignIn(t, c)
	return e.rpc(c, e.srv.URL), c
}

func codeOf(err error) connect.Code {
	var ce *connect.Error
	if errors.As(err, &ce) {
		return ce.Code()
	}
	return connect.CodeUnknown
}

func getSelf(t *testing.T, cl clients) (*appv1.User, error) {
	t.Helper()
	resp, err := cl.users.GetSelf(context.Background(), connect.NewRequest(&appv1.GetSelfRequest{}))
	if err != nil {
		return nil, err
	}
	return resp.Msg.GetUser(), nil
}

// currentSessionID returns the id of the session whose cookie the browser
// behind the web clients cl holds.
func (e *env) currentSessionID(t *testing.T, cl clients) int64 {
	t.Helper()
	if cl.browser == nil {
		t.Fatal("currentSessionID needs web clients")
	}
	cookie := e.cookie(t, cl.browser, auth.SessionCookieName)
	if cookie == nil {
		t.Fatal("no session cookie")
		return 0
	}
	raw, err := base64.RawURLEncoding.DecodeString(cookie.Value)
	if err != nil {
		t.Fatalf("session cookie: %v", err)
	}
	hash := sha256.Sum256(raw)
	var id int64
	if err := e.store.Pool().QueryRow(context.Background(),
		`SELECT id FROM user_sessions WHERE token_hash = $1`, hash[:]).Scan(&id); err != nil {
		t.Fatalf("session of the cookie: %v", err)
	}
	return id
}

// activeSessionIDs returns the not yet revoked sessions of the user the
// clients cl are signed in as.
func (e *env) activeSessionIDs(t *testing.T, cl clients) []int64 {
	t.Helper()
	self, err := getSelf(t, cl)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := e.store.Pool().Query(context.Background(),
		`SELECT id FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY id`, self.GetId())
	if err != nil {
		t.Fatal(err)
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return ids
}

// makeGrantDue backdates the session's last grant check by two hours.
func (e *env) makeGrantDue(t *testing.T, sessionID int64) {
	t.Helper()
	ran, err := e.store.CheckGrant(context.Background(), sessionID, -48*time.Hour,
		func(context.Context, store.GrantCandidate) store.GrantOutcome {
			return store.GrantOutcome{Result: store.GrantRetry, RetryAfter: -50 * time.Hour}
		})
	if err != nil || !ran {
		t.Fatalf("makeGrantDue: %v, %v", ran, err)
	}
}

// postLogoutToken posts a back-channel logout like the IdP does: no
// cookies, no Origin.
func postLogoutToken(t *testing.T, e *env, token string) int {
	t.Helper()
	resp, err := e.srv.Client().PostForm(e.srv.URL+"/auth/backchannel-logout", url.Values{"logout_token": {token}})
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	return resp.StatusCode
}
