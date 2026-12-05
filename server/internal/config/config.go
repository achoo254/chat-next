// Package config reads the server configuration from environment variables.
// Errors name the variable and never include its value, because several
// variables hold secrets.
package config

import (
	"bytes"
	"crypto/ecdsa"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"app.local/server/internal/webpush"
)

// Environments.
const (
	EnvProduction  = "production"
	EnvDevelopment = "development"
)

// Defaults of optional variables.
const (
	DefaultListenAddr = "127.0.0.1:4600"
	// DefaultTenantID is the tenant_id of every row, kept as a constant:
	// Mini App initData signatures, media tokens and the clients' local
	// database names are derived from it, so it must never change.
	DefaultTenantID     = "primary"
	DefaultTenantDomain = "hoandat.com"
	// DefaultAppURLScheme matches urlScheme in brand.config.json.
	DefaultAppURLScheme = "com.hoandat.chat"
	// DefaultVictoriaMetricsURL and DefaultVictoriaLogsURL are the Victoria
	// stack on the same server (loopback only).
	DefaultVictoriaMetricsURL = "http://127.0.0.1:8428"
	DefaultVictoriaLogsURL    = "http://127.0.0.1:9428"
)

// SessionKeyMinLen is the minimum decoded length of SESSION_KEY.
const SessionKeyMinLen = 32

// Config is the configuration of the api role.
type Config struct {
	Env              string
	ListenAddr       string
	PublicURL        *url.URL // origin only: scheme://host[:port]
	DatabaseURL      string
	OIDCIssuer       string
	OIDCClientID     string
	OIDCClientSecret string
	// TuneloGrantRevokeURL (TUNELO_GRANT_REVOKE_URL, optional) is the IdP
	// endpoint that revokes the tunelo-agent grant of a removed machine,
	// called with the chat's client credentials (OIDC_CLIENT_ID and
	// OIDC_CLIENT_SECRET). Empty: removed machines keep their grant
	// recorded as pending until it is set.
	TuneloGrantRevokeURL string
	SessionKey           []byte
	// SessionKeyPrevious (SESSION_KEY_PREVIOUS, optional) still opens values
	// sealed and tokens signed before a key rotation; nothing new uses it.
	SessionKeyPrevious []byte
	// TenantID is always DefaultTenantID (one tenant per database).
	TenantID string
	// TenantDomain (TENANT_DOMAIN) is the domain the service runs under,
	// returned to clients as tenant_name.
	TenantDomain string
	// AppURLScheme is the app's own scheme allowed in message links
	// (ADR 0004).
	AppURLScheme string
	// NativeSignInOff (NATIVE_SIGN_IN=off) turns the iOS and Android apps'
	// sign-in off: GetAuthConfig and ExchangeNativeCode refuse them. Existing
	// app sessions keep working until they end.
	NativeSignInOff bool
	// DevOrigins is empty in production even when DEV_ORIGINS is set.
	DevOrigins []string
	// OperatorUserIDs may use the moderation queue (CHAT_OPERATOR_USER_IDS);
	// empty by default, so nobody can.
	OperatorUserIDs []int64
	// MaxOnlineUsers caps the people with an open realtime socket in this
	// process (CHAT_MAX_ONLINE_USERS, default DefaultMaxOnlineUsers; 0: no
	// cap). Someone over it keeps "connecting" and retries; RPC still works.
	MaxOnlineUsers int
	// BotWebhookLocal lets bot webhooks use http, loopback addresses and any
	// port (BOT_WEBHOOK_ALLOW_LOCAL, development only: a local receiver in
	// development and end-to-end tests).
	BotWebhookLocal bool
	// BridgeEnabled turns the Chat Bridge on (BRIDGE_ENABLED, default off):
	// accounts of other apps are connected and their conversations synced
	// into Chat (ADR 0022). Without it no bridge loop runs and BridgeService
	// answers that the feature is off.
	BridgeEnabled bool
	// KBEnabled turns the knowledge base on (KB_ENABLED, default off; ADR
	// 0035). Off, nothing of package kb runs.
	KBEnabled bool
	// KBStateFile is the absolute path of the knowledge base switch file
	// (KB_STATE_FILE, required when KB_ENABLED is set): outside the release,
	// the media and any database restore. A missing or damaged file refuses
	// every knowledge base read and write.
	KBStateFile string
	// KBPrivacyLogDir is the absolute directory of the knowledge base
	// privacy log (KB_PRIVACY_LOG_DIR, required when KB_ENABLED is set):
	// outside the release, the media and any database restore, like the
	// state file.
	KBPrivacyLogDir string
	// KBPrivacyLogRecipient is the absolute path of the OpenPGP public key
	// file the privacy log is encrypted for (KB_PRIVACY_LOG_RECIPIENT,
	// required when KB_ENABLED is set). Its secret key is never on the
	// server.
	KBPrivacyLogRecipient string
	// KBPrivacyLogKeepDays is how many days whole old segments of the
	// privacy log are kept (KB_PRIVACY_LOG_KEEP_DAYS, default 90). Below 14,
	// the retention of the database dumps on the server, is refused: a dump
	// the log no longer reaches back to could not be brought up to date.
	KBPrivacyLogKeepDays int
	// KBTikaURL is the Apache Tika that extracts the text of stored files
	// (KB_TIKA_URL, http on the loopback, optional): empty keeps files
	// without their text, so they are found by name only.
	KBTikaURL string
	// KBOfficeOrigin is the origin of the Office editor the web app embeds
	// to view and edit Word, Excel and PowerPoint files (KB_OFFICE_ORIGIN,
	// https://host with no path, optional): empty keeps those files to
	// their download. It must allow the chat in its frame-ancestors.
	KBOfficeOrigin string
	// KBShareOrigin is the share site of the knowledge base (KB_SHARE_ORIGIN,
	// https://host with no path, optional, only with KB_ENABLED): requests for
	// its host get the share pages only, without the chat's session, RPC or
	// realtime routes. Empty serves no share pages.
	KBShareOrigin string
	// KBViewerOrigin is the share site's Office viewer (KB_OFFICE_VIEWER_ORIGIN,
	// https://host with no path, optional, only with KB_SHARE_ORIGIN): a
	// registrable domain apart from the chat and the share site, whose
	// sandboxed frame shows shared Word, Excel and PowerPoint files. Empty
	// keeps the viewer off; downloads stay.
	KBViewerOrigin string
	// MetricsEnabled turns the metric boards on (METRICS_ENABLED, default
	// off; ADR 0036). Off, MetricsService answers metrics_disabled to all.
	MetricsEnabled bool
	// MetricsOwnerIDs are the accounts that may use metric boards while they
	// are on (METRICS_OWNER_IDS, comma-separated user ids). Empty lets
	// nobody in, even with METRICS_ENABLED set.
	MetricsOwnerIDs []int64
	// IntelEnabled turns the security news on (INTEL_ENABLED, default off;
	// ADR 0040). Off, IntelService answers intel_disabled to all and the
	// MCP intel_ tools are not listed.
	IntelEnabled bool
	// IntelOwnerIDs are the accounts that may use the security news while
	// it is on (INTEL_OWNER_IDS, comma-separated user ids). Empty lets
	// nobody in, even with INTEL_ENABLED set.
	IntelOwnerIDs []int64
	// TelegramAPIID and TelegramAPIHash are the app registered at
	// my.telegram.org (TELEGRAM_API_ID, TELEGRAM_API_HASH). With both set
	// the bridge can connect Telegram accounts; with neither it offers no
	// Telegram. The hash is a secret: it is never logged or sent to a client.
	TelegramAPIID   int
	TelegramAPIHash string
	// BridgePhoneKey (BRIDGE_PHONE_KEY, optional, base64 of at least
	// SessionKeyMinLen bytes, not SESSION_KEY) keys the HMAC that stands for
	// the phone number a user's own Telegram or Zalo account was verified with
	// (users.phone_hmac), so people can find that user by number. Unset, no
	// number is kept and finding by phone is off. It is never logged, and
	// changing it makes every stored hash useless until each account connects
	// again.
	BridgePhoneKey []byte
	// ZaloSidecarBundle is the absolute path of the Zalo sidecar bundle
	// (ZALO_SIDECAR_BUNDLE, server/internal/bridge/adapters/zalo/sidecar/dist/
	// zalo-sidecar.cjs). Empty, the default, offers no Zalo. When set,
	// ZALO_NODE_PATH (absolute path of node) and ZALO_SANDBOX_USER (the OS
	// user the sidecar runs as, through sudo) are required; ZALO_SIDECAR_SHA256
	// overrides the digest read from the bundle's .sha256 file; ZALO_SUDO_PATH
	// is sudo (absolute, default /usr/bin/sudo). The sandbox itself, the
	// sudoers rule included, is checked when the adapters are built
	// (zalo.NewSandboxedRunner).
	ZaloSidecarBundle string
	ZaloNodePath      string
	ZaloSandboxUser   string
	ZaloSidecarSHA256 string
	ZaloSudoPath      string
	// OutboundDeny are addresses (or CIDR ranges) that requests to URLs
	// chosen by users and bots never reach (OUTBOUND_DENY_CIDRS): the
	// server's own public addresses, so a bot webhook or a link preview
	// cannot call other sites hosted on the same machine. The public
	// addresses of the host's interfaces are refused as well (api role).
	OutboundDeny []netip.Prefix
	// VictoriaMetricsURL (VICTORIA_METRICS_URL) and VictoriaLogsURL
	// (VICTORIA_LOGS_URL) are the origins the operators' read-only MCP
	// infrastructure tools query. Only http(s) loopback origins are
	// accepted: these tools must never reach another host.
	VictoriaMetricsURL string
	VictoriaLogsURL    string
	// Media is nil when MEDIA_S3_ENDPOINT is unset: media RPCs then answer
	// failed_precondition and AppConfig.upload_size_max_bytes is 0.
	Media *Media
	// WebPush is nil when WEB_PUSH_VAPID_PRIVATE_KEY is unset: PushService
	// then reports no key and refuses registrations.
	WebPush *WebPush
	// Abuse holds the anti-spam thresholds (ABUSE_*).
	Abuse Abuse
}

// Abuse holds the anti-spam thresholds. Each comes from its ABUSE_*
// variable, defaults to the value in DefaultAbuse, and 0 turns its rule off.
type Abuse struct {
	// StrangerChatsNew caps the private chats a young account starts with
	// strangers in 24 hours (ABUSE_STRANGER_CHATS_NEW).
	StrangerChatsNew int
	// StrangerChats is the same cap for older accounts (ABUSE_STRANGER_CHATS).
	StrangerChats int
	// NewAccountDays is the age below which an account is young
	// (ABUSE_NEW_ACCOUNT_DAYS).
	NewAccountDays int
	// Reporters is how many distinct people with open reports against an
	// account in 30 days stop its new chats with strangers until a moderator
	// reviews them (ABUSE_REPORTERS).
	Reporters int
	// SignupsPerIPHour caps the chat accounts created at first sign-in from
	// one address in an hour (ABUSE_SIGNUPS_PER_IP_HOUR).
	SignupsPerIPHour int
	// SignupsPer10Min caps the chat accounts the tenant creates in ten
	// minutes (ABUSE_SIGNUPS_PER_10MIN).
	SignupsPer10Min int
}

// DefaultAbuse are the thresholds used when ABUSE_* are unset.
func DefaultAbuse() Abuse {
	return Abuse{StrangerChatsNew: 20, StrangerChats: 50, NewAccountDays: 7, Reporters: 3, SignupsPerIPHour: 30, SignupsPer10Min: 300}
}

// DefaultMaxOnlineUsers is the load test's safe level on the shared server
// (plans/dattqh/reports/load-test-261017-1102-round1.md).
const DefaultMaxOnlineUsers = 1000

// abuseValueMax bounds every ABUSE_* value.
const abuseValueMax = 1_000_000

func loadAbuse(get func(string) string) (Abuse, []error) {
	a := DefaultAbuse()
	var errs []error
	for _, v := range []struct {
		name string
		dst  *int
	}{
		{"ABUSE_STRANGER_CHATS_NEW", &a.StrangerChatsNew},
		{"ABUSE_STRANGER_CHATS", &a.StrangerChats},
		{"ABUSE_NEW_ACCOUNT_DAYS", &a.NewAccountDays},
		{"ABUSE_REPORTERS", &a.Reporters},
		{"ABUSE_SIGNUPS_PER_IP_HOUR", &a.SignupsPerIPHour},
		{"ABUSE_SIGNUPS_PER_10MIN", &a.SignupsPer10Min},
	} {
		raw := get(v.name)
		if raw == "" {
			continue
		}
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 || n > abuseValueMax {
			errs = append(errs, invalid(v.name, fmt.Sprintf("must be a whole number from 0 to %d", abuseValueMax)))
			continue
		}
		*v.dst = n
	}
	return a, errs
}

// WebPush configures notifications to closed browser apps (package push).
type WebPush struct {
	// VAPIDKey is the VAPID private key (WEB_PUSH_VAPID_PRIVATE_KEY): the
	// 32-byte P-256 scalar, base64url. Its public key is derived from it.
	VAPIDKey *ecdsa.PrivateKey
	// Subject is the operator contact push services see (WEB_PUSH_SUBJECT,
	// mailto: or https:); CHAT_PUBLIC_URL by default.
	Subject string
	// AllowLocal accepts loopback endpoints (WEB_PUSH_ALLOW_LOCAL,
	// development only: the end-to-end tests' push receiver).
	AllowLocal bool
}

// Development reports whether the server runs in the development environment.
func (c Config) Development() bool {
	return c.Env == EnvDevelopment
}

// PublicOrigin is the origin of CHAT_PUBLIC_URL, e.g. https://chat.hoandat.com.
func (c Config) PublicOrigin() string {
	return c.PublicURL.Scheme + "://" + c.PublicURL.Host
}

// MobileRedirectURL is the redirect URI of the native app's IdP client
// (chat-mobile): the private-use scheme URI <APP_URL_SCHEME>:/auth/callback
// (RFC 8252 §7.1), which the IdP registers as CHAT_MOBILE_REDIRECT_URI. ""
// when native sign-in is off.
func (c Config) MobileRedirectURL() string {
	if c.NativeSignInOff {
		return ""
	}
	return c.AppURLScheme + ":/auth/callback"
}

// Lookup reads one variable, like os.LookupEnv.
type Lookup func(key string) (string, bool)

// VarError reports a missing or invalid variable without its value.
type VarError struct {
	Name   string
	Reason string
}

func (e *VarError) Error() string {
	return e.Name + ": " + e.Reason
}

func missing(name string) error {
	return &VarError{Name: name, Reason: "is required"}
}

func invalid(name, reason string) error {
	return &VarError{Name: name, Reason: reason}
}

var (
	schemePattern = regexp.MustCompile(`^[a-z][a-z0-9+.-]{0,62}$`)
	domainPattern = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)
)

// Load reads and validates the api configuration. Every problem is reported
// (joined), not only the first.
func Load(lookup Lookup) (Config, error) {
	var errs []error
	get := func(name string) string {
		v, _ := lookup(name)
		return strings.TrimSpace(v)
	}
	required := func(name string) string {
		v := get(name)
		if v == "" {
			errs = append(errs, missing(name))
		}
		return v
	}
	orDefault := func(name, def string) string {
		if v := get(name); v != "" {
			return v
		}
		return def
	}

	c := Config{
		Env:              required("CHAT_ENV"),
		ListenAddr:       orDefault("CHAT_LISTEN_ADDR", DefaultListenAddr),
		DatabaseURL:      required("DATABASE_URL"),
		OIDCClientID:     required("OIDC_CLIENT_ID"),
		OIDCClientSecret: required("OIDC_CLIENT_SECRET"),
		TenantID:         DefaultTenantID,
		TenantDomain:     strings.ToLower(orDefault("TENANT_DOMAIN", DefaultTenantDomain)),
		AppURLScheme:     strings.ToLower(orDefault("APP_URL_SCHEME", DefaultAppURLScheme)),
	}
	switch get("NATIVE_SIGN_IN") {
	case "", "on":
	case "off":
		c.NativeSignInOff = true
	default:
		errs = append(errs, invalid("NATIVE_SIGN_IN", "must be on or off"))
	}
	if c.Env != "" && c.Env != EnvProduction && c.Env != EnvDevelopment {
		errs = append(errs, invalid("CHAT_ENV", "must be production or development"))
	}
	production := c.Env == EnvProduction

	if _, port, err := net.SplitHostPort(c.ListenAddr); err != nil || port == "" {
		errs = append(errs, invalid("CHAT_LISTEN_ADDR", "must be host:port"))
	}

	if raw := required("CHAT_PUBLIC_URL"); raw != "" {
		u, err := parseOrigin(raw)
		switch {
		case err != nil:
			errs = append(errs, invalid("CHAT_PUBLIC_URL", err.Error()))
		case production && u.Scheme != "https":
			errs = append(errs, invalid("CHAT_PUBLIC_URL", "must use https in production"))
		default:
			c.PublicURL = u
		}
	}

	if raw := required("OIDC_ISSUER"); raw != "" {
		u, err := url.Parse(raw)
		switch {
		case err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") || u.RawQuery != "" || u.Fragment != "":
			errs = append(errs, invalid("OIDC_ISSUER", "must be an absolute http(s) URL"))
		case production && u.Scheme != "https":
			errs = append(errs, invalid("OIDC_ISSUER", "must use https in production"))
		default:
			c.OIDCIssuer = raw
		}
	}

	if raw := get("TUNELO_GRANT_REVOKE_URL"); raw != "" {
		u, err := url.Parse(raw)
		switch {
		case err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.Fragment != "":
			errs = append(errs, invalid("TUNELO_GRANT_REVOKE_URL", "must be an absolute http(s) URL"))
		case production && u.Scheme != "https":
			errs = append(errs, invalid("TUNELO_GRANT_REVOKE_URL", "must use https in production"))
		default:
			c.TuneloGrantRevokeURL = raw
		}
	}

	if raw := required("SESSION_KEY"); raw != "" {
		key, err := decodeKey(raw)
		switch {
		case err != nil:
			errs = append(errs, invalid("SESSION_KEY", "must be base64"))
		case len(key) < SessionKeyMinLen:
			errs = append(errs, invalid("SESSION_KEY", fmt.Sprintf("must decode to at least %d bytes", SessionKeyMinLen)))
		default:
			c.SessionKey = key
		}
	}
	if raw := get("SESSION_KEY_PREVIOUS"); raw != "" {
		key, err := decodeKey(raw)
		switch {
		case err != nil:
			errs = append(errs, invalid("SESSION_KEY_PREVIOUS", "must be base64"))
		case len(key) < SessionKeyMinLen:
			errs = append(errs, invalid("SESSION_KEY_PREVIOUS", fmt.Sprintf("must decode to at least %d bytes", SessionKeyMinLen)))
		case bytes.Equal(key, c.SessionKey):
			errs = append(errs, invalid("SESSION_KEY_PREVIOUS", "must differ from SESSION_KEY"))
		default:
			c.SessionKeyPrevious = key
		}
	}

	if !schemePattern.MatchString(c.AppURLScheme) || c.AppURLScheme == "http" || c.AppURLScheme == "https" {
		errs = append(errs, invalid("APP_URL_SCHEME", "must be a URL scheme like com.example.chat"))
	}
	if !domainPattern.MatchString(c.TenantDomain) {
		errs = append(errs, invalid("TENANT_DOMAIN", "must be a domain name"))
	}

	if raw := get("DEV_ORIGINS"); raw != "" && !production {
		for item := range strings.SplitSeq(raw, ",") {
			item = strings.TrimSpace(item)
			if item == "" {
				continue
			}
			u, err := parseOrigin(item)
			if err != nil {
				errs = append(errs, invalid("DEV_ORIGINS", "every item must be an origin like http://localhost:5173"))
				break
			}
			c.DevOrigins = append(c.DevOrigins, u.Scheme+"://"+u.Host)
		}
	}

	if raw := get("CHAT_OPERATOR_USER_IDS"); raw != "" {
		ids, err := parseUserIDs(raw)
		if err != nil {
			errs = append(errs, invalid("CHAT_OPERATOR_USER_IDS", err.Error()))
		}
		c.OperatorUserIDs = ids
	}

	c.MaxOnlineUsers = DefaultMaxOnlineUsers
	if raw := get("CHAT_MAX_ONLINE_USERS"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 || n > abuseValueMax {
			errs = append(errs, invalid("CHAT_MAX_ONLINE_USERS", fmt.Sprintf("must be a whole number from 0 to %d", abuseValueMax)))
		} else {
			c.MaxOnlineUsers = n
		}
	}

	switch raw := get("BOT_WEBHOOK_ALLOW_LOCAL"); raw {
	case "", "false", "0":
	case "true", "1":
		if production {
			errs = append(errs, invalid("BOT_WEBHOOK_ALLOW_LOCAL", "is only allowed when CHAT_ENV=development"))
		}
		c.BotWebhookLocal = !production
	default:
		errs = append(errs, invalid("BOT_WEBHOOK_ALLOW_LOCAL", "must be true or false"))
	}

	switch raw := get("BRIDGE_ENABLED"); raw {
	case "", "false", "0":
	case "true", "1":
		c.BridgeEnabled = true
	default:
		errs = append(errs, invalid("BRIDGE_ENABLED", "must be true or false"))
	}

	switch raw := get("KB_ENABLED"); raw {
	case "", "false", "0":
	case "true", "1":
		c.KBEnabled = true
	default:
		errs = append(errs, invalid("KB_ENABLED", "must be true or false"))
	}
	if raw := get("KB_STATE_FILE"); raw != "" {
		if !filepath.IsAbs(raw) || filepath.Clean(raw) != raw {
			errs = append(errs, invalid("KB_STATE_FILE", "must be a clean absolute path"))
		} else {
			c.KBStateFile = raw
		}
	} else if c.KBEnabled {
		errs = append(errs, invalid("KB_STATE_FILE", "is required when KB_ENABLED is set"))
	}
	for _, v := range []struct {
		name string
		dst  *string
	}{{"KB_PRIVACY_LOG_DIR", &c.KBPrivacyLogDir}, {"KB_PRIVACY_LOG_RECIPIENT", &c.KBPrivacyLogRecipient}} {
		raw := get(v.name)
		switch {
		case raw == "" && c.KBEnabled:
			errs = append(errs, invalid(v.name, "is required when KB_ENABLED is set"))
		case raw == "":
		case !filepath.IsAbs(raw) || filepath.Clean(raw) != raw:
			errs = append(errs, invalid(v.name, "must be a clean absolute path"))
		default:
			*v.dst = raw
		}
	}
	c.KBPrivacyLogKeepDays = 90
	if raw := get("KB_PRIVACY_LOG_KEEP_DAYS"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 14 || n > 3650 {
			errs = append(errs, invalid("KB_PRIVACY_LOG_KEEP_DAYS", "must be a whole number of days from 14 (the database dumps are kept that long) to 3650"))
		} else {
			c.KBPrivacyLogKeepDays = n
		}
	}
	if raw := get("KB_TIKA_URL"); raw != "" {
		u, err := url.Parse(raw)
		host := ""
		if err == nil {
			host = u.Hostname()
		}
		if ip := net.ParseIP(host); err != nil || u.Scheme != "http" || (host != "localhost" && (ip == nil || !ip.IsLoopback())) {
			errs = append(errs, invalid("KB_TIKA_URL", "must be http://<loopback address>:<port>"))
		} else {
			c.KBTikaURL = raw
		}
	}
	if raw := get("KB_OFFICE_ORIGIN"); raw != "" {
		u, err := url.Parse(raw)
		if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
			errs = append(errs, invalid("KB_OFFICE_ORIGIN", "must be https://<host> with no path"))
		} else {
			c.KBOfficeOrigin = u.Scheme + "://" + u.Host
		}
	}

	if raw := get("KB_SHARE_ORIGIN"); raw != "" {
		u, err := url.Parse(raw)
		switch {
		case err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "":
			errs = append(errs, invalid("KB_SHARE_ORIGIN", "must be https://<host> with no path"))
		case !c.KBEnabled:
			errs = append(errs, invalid("KB_SHARE_ORIGIN", "needs KB_ENABLED"))
		default:
			c.KBShareOrigin = u.Scheme + "://" + strings.ToLower(u.Host)
		}
	}
	if raw := get("KB_OFFICE_VIEWER_ORIGIN"); raw != "" {
		u, err := url.Parse(raw)
		host := ""
		if err == nil {
			host = strings.ToLower(u.Host)
		}
		switch {
		case err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "":
			errs = append(errs, invalid("KB_OFFICE_VIEWER_ORIGIN", "must be https://<host> with no path"))
		case c.KBShareOrigin == "":
			errs = append(errs, invalid("KB_OFFICE_VIEWER_ORIGIN", "needs KB_SHARE_ORIGIN"))
		case "https://"+host == c.KBShareOrigin || (c.PublicURL != nil && host == strings.ToLower(c.PublicURL.Host)):
			errs = append(errs, invalid("KB_OFFICE_VIEWER_ORIGIN", "needs a host of its own"))
		default:
			c.KBViewerOrigin = "https://" + host
		}
	}

	switch raw := get("METRICS_ENABLED"); raw {
	case "", "false", "0":
	case "true", "1":
		c.MetricsEnabled = true
	default:
		errs = append(errs, invalid("METRICS_ENABLED", "must be true or false"))
	}
	if raw := get("METRICS_OWNER_IDS"); raw != "" {
		ids, err := parseUserIDs(raw)
		if err != nil {
			errs = append(errs, invalid("METRICS_OWNER_IDS", err.Error()))
		}
		c.MetricsOwnerIDs = ids
	}

	switch raw := get("INTEL_ENABLED"); raw {
	case "", "false", "0":
	case "true", "1":
		c.IntelEnabled = true
	default:
		errs = append(errs, invalid("INTEL_ENABLED", "must be true or false"))
	}
	if raw := get("INTEL_OWNER_IDS"); raw != "" {
		ids, err := parseUserIDs(raw)
		if err != nil {
			errs = append(errs, invalid("INTEL_OWNER_IDS", err.Error()))
		}
		c.IntelOwnerIDs = ids
	}

	if raw := get("TELEGRAM_API_ID"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 {
			errs = append(errs, invalid("TELEGRAM_API_ID", "must be the numeric api_id of the app"))
		} else {
			c.TelegramAPIID = n
		}
	}
	c.TelegramAPIHash = get("TELEGRAM_API_HASH")
	if (c.TelegramAPIID == 0) != (c.TelegramAPIHash == "") {
		errs = append(errs, invalid("TELEGRAM_API_ID", "and TELEGRAM_API_HASH must be set together"))
	}

	if raw := get("BRIDGE_PHONE_KEY"); raw != "" {
		key, err := decodeKey(raw)
		switch {
		case err != nil:
			errs = append(errs, invalid("BRIDGE_PHONE_KEY", "must be base64"))
		case len(key) < SessionKeyMinLen:
			errs = append(errs, invalid("BRIDGE_PHONE_KEY", fmt.Sprintf("must decode to at least %d bytes", SessionKeyMinLen)))
		case bytes.Equal(key, c.SessionKey) || bytes.Equal(key, c.SessionKeyPrevious):
			errs = append(errs, invalid("BRIDGE_PHONE_KEY", "must differ from SESSION_KEY and SESSION_KEY_PREVIOUS"))
		default:
			c.BridgePhoneKey = key
		}
	}

	if raw := get("ZALO_SIDECAR_BUNDLE"); raw != "" {
		c.ZaloSidecarBundle = raw
		c.ZaloNodePath = get("ZALO_NODE_PATH")
		c.ZaloSandboxUser = get("ZALO_SANDBOX_USER")
		c.ZaloSidecarSHA256 = get("ZALO_SIDECAR_SHA256")
		c.ZaloSudoPath = get("ZALO_SUDO_PATH")
		if c.ZaloSudoPath == "" {
			c.ZaloSudoPath = "/usr/bin/sudo"
		} else if !filepath.IsAbs(c.ZaloSudoPath) {
			errs = append(errs, invalid("ZALO_SUDO_PATH", "must be an absolute path"))
		}
		if !filepath.IsAbs(raw) {
			errs = append(errs, invalid("ZALO_SIDECAR_BUNDLE", "must be an absolute path"))
		}
		if !filepath.IsAbs(c.ZaloNodePath) {
			errs = append(errs, invalid("ZALO_NODE_PATH", "must be the absolute path of node when ZALO_SIDECAR_BUNDLE is set"))
		}
		if c.ZaloSandboxUser == "" {
			errs = append(errs, invalid("ZALO_SANDBOX_USER", "must name the OS user the Zalo sidecar runs as when ZALO_SIDECAR_BUNDLE is set"))
		}
		if c.ZaloSidecarSHA256 != "" && !sha256Hex.MatchString(c.ZaloSidecarSHA256) {
			errs = append(errs, invalid("ZALO_SIDECAR_SHA256", "must be 64 lowercase hex digits"))
		}
	}

	if raw := get("OUTBOUND_DENY_CIDRS"); raw != "" {
		deny, err := parsePrefixes(raw)
		if err != nil {
			errs = append(errs, invalid("OUTBOUND_DENY_CIDRS", err.Error()))
		}
		c.OutboundDeny = deny
	}

	for _, v := range []struct {
		name, def string
		dst       *string
	}{
		{"VICTORIA_METRICS_URL", DefaultVictoriaMetricsURL, &c.VictoriaMetricsURL},
		{"VICTORIA_LOGS_URL", DefaultVictoriaLogsURL, &c.VictoriaLogsURL},
	} {
		origin, err := parseLoopbackOrigin(orDefault(v.name, v.def))
		if err != nil {
			errs = append(errs, invalid(v.name, err.Error()))
			continue
		}
		*v.dst = origin
	}

	media, mediaErrs := loadMedia(get, production, c.PublicURL)
	errs = append(errs, mediaErrs...)
	c.Media = media
	if c.KBShareOrigin != "" {
		shareHost := strings.TrimPrefix(c.KBShareOrigin, "https://")
		if c.PublicURL != nil && strings.EqualFold(c.PublicURL.Host, shareHost) ||
			c.Media != nil && c.Media.PublicURL != nil && strings.EqualFold(c.Media.PublicURL.Host, shareHost) {
			errs = append(errs, invalid("KB_SHARE_ORIGIN", "must be a different host than CHAT_PUBLIC_URL and MEDIA_PUBLIC_URL"))
		}
	}

	webPush, webPushErrs := loadWebPush(get, production, c.PublicURL)
	errs = append(errs, webPushErrs...)
	c.WebPush = webPush

	abuse, abuseErrs := loadAbuse(get)
	errs = append(errs, abuseErrs...)
	c.Abuse = abuse

	if len(errs) > 0 {
		return Config{}, errors.Join(errs...)
	}
	return c, nil
}

// operatorIDsMax bounds CHAT_OPERATOR_USER_IDS.
const operatorIDsMax = 100

// parseUserIDs reads a comma-separated list of positive user ids below
// 2^53 (ADR 0001), ignoring empty items and duplicates.
func parseUserIDs(raw string) ([]int64, error) {
	seen := map[int64]bool{}
	var ids []int64
	for item := range strings.SplitSeq(raw, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		id, err := strconv.ParseInt(item, 10, 64)
		if err != nil || id <= 0 || id >= 1<<53 {
			return nil, errors.New("must be a comma-separated list of user ids")
		}
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	if len(ids) > operatorIDsMax {
		return nil, fmt.Errorf("at most %d user ids", operatorIDsMax)
	}
	return ids, nil
}

// outboundDenyMax bounds OUTBOUND_DENY_CIDRS.
const outboundDenyMax = 100

// parsePrefixes reads a comma-separated list of IP addresses and CIDR
// ranges (an address is a range of one), ignoring empty items. IPv4-mapped
// IPv6 forms are stored as IPv4.
func parsePrefixes(raw string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for item := range strings.SplitSeq(raw, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		var p netip.Prefix
		if strings.Contains(item, "/") {
			parsed, err := netip.ParsePrefix(item)
			if err != nil {
				return nil, errors.New("must be a comma-separated list of IP addresses or CIDR ranges")
			}
			p = parsed
		} else {
			a, err := netip.ParseAddr(item)
			if err != nil || a.Zone() != "" {
				return nil, errors.New("must be a comma-separated list of IP addresses or CIDR ranges")
			}
			p = netip.PrefixFrom(a, a.BitLen())
		}
		if p.Addr().Is4In6() && p.Bits() >= 96 {
			p = netip.PrefixFrom(p.Addr().Unmap(), p.Bits()-96)
		}
		out = append(out, p.Masked())
	}
	if len(out) > outboundDenyMax {
		return nil, fmt.Errorf("at most %d items", outboundDenyMax)
	}
	return out, nil
}

// LoadDatabaseURL reads only DATABASE_URL, for the migrate role.
func LoadDatabaseURL(lookup Lookup) (string, error) {
	v, _ := lookup("DATABASE_URL")
	if v = strings.TrimSpace(v); v == "" {
		return "", missing("DATABASE_URL")
	}
	return v, nil
}

// parseOrigin accepts scheme://host[:port] with an optional trailing slash
// and nothing else.
func parseOrigin(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil {
		return nil, errors.New("must be an absolute URL like https://chat.example.com")
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return nil, errors.New("must use http or https")
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("must not have a path, query or fragment")
	}
	return &url.URL{Scheme: u.Scheme, Host: strings.ToLower(u.Host)}, nil
}

// parseLoopbackOrigin accepts an http(s) origin whose host is localhost or
// a loopback address, and returns it as scheme://host[:port].
func parseLoopbackOrigin(raw string) (string, error) {
	u, err := parseOrigin(raw)
	if err != nil {
		return "", err
	}
	host := u.Hostname()
	if host != "localhost" {
		addr, err := netip.ParseAddr(host)
		if err != nil || !addr.IsLoopback() || addr.Zone() != "" {
			return "", errors.New("must be a loopback origin like http://127.0.0.1:8428")
		}
	}
	return u.Scheme + "://" + u.Host, nil
}

// decodeKey accepts standard or URL-safe base64, padded or not.
func decodeKey(s string) ([]byte, error) {
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if b, err := enc.DecodeString(s); err == nil {
			return b, nil
		}
	}
	return nil, errors.New("not base64")
}

// loadWebPush reads the WEB_PUSH_* variables; nil without a VAPID key.
func loadWebPush(get func(string) string, production bool, public *url.URL) (*WebPush, []error) {
	var errs []error
	allowLocal := false
	switch raw := get("WEB_PUSH_ALLOW_LOCAL"); raw {
	case "", "false", "0":
	case "true", "1":
		if production {
			errs = append(errs, invalid("WEB_PUSH_ALLOW_LOCAL", "is only allowed when CHAT_ENV=development"))
		}
		allowLocal = !production
	default:
		errs = append(errs, invalid("WEB_PUSH_ALLOW_LOCAL", "must be true or false"))
	}
	raw := get("WEB_PUSH_VAPID_PRIVATE_KEY")
	if raw == "" {
		if get("WEB_PUSH_SUBJECT") != "" {
			errs = append(errs, invalid("WEB_PUSH_SUBJECT", "needs WEB_PUSH_VAPID_PRIVATE_KEY"))
		}
		return nil, errs
	}
	key, err := webpush.ParseVAPIDKey(raw)
	if err != nil {
		errs = append(errs, invalid("WEB_PUSH_VAPID_PRIVATE_KEY", "must be a base64url P-256 private key (32 bytes)"))
	}
	subject := get("WEB_PUSH_SUBJECT")
	switch {
	case subject != "" && !strings.HasPrefix(subject, "mailto:") && !strings.HasPrefix(subject, "https://"):
		errs = append(errs, invalid("WEB_PUSH_SUBJECT", "must be a mailto: or https: URI"))
	case subject == "" && public != nil && public.Scheme == "https":
		subject = public.String()
	case subject == "":
		errs = append(errs, invalid("WEB_PUSH_SUBJECT", "is required when CHAT_PUBLIC_URL is not https"))
	}
	if len(errs) > 0 {
		return nil, errs
	}
	return &WebPush{VAPIDKey: key, Subject: subject, AllowLocal: allowLocal}, nil
}

// sha256Hex is a SHA-256 digest written as hex.
var sha256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)
