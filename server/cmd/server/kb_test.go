package main

import (
	"bytes"
	"encoding/base64"
	"strings"
	"testing"
)

// kbEnv is a configuration with the knowledge base on; nothing connects.
func kbEnv(t *testing.T, enabled string) {
	t.Helper()
	env := map[string]string{
		"CHAT_ENV":                 "production",
		"CHAT_PUBLIC_URL":          "https://chat.example.com",
		"DATABASE_URL":             "postgres://127.0.0.1:1/chat",
		"OIDC_ISSUER":              "https://auth.example.com",
		"OIDC_CLIENT_ID":           "chat-web",
		"OIDC_CLIENT_SECRET":       "client-secret-value",
		"SESSION_KEY":              base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("k"), 32)),
		"KB_ENABLED":               enabled,
		"KB_STATE_FILE":            "/var/lib/chat-kb/switch.json",
		"KB_PRIVACY_LOG_DIR":       "/var/lib/chat-kb/privacy-log",
		"KB_PRIVACY_LOG_RECIPIENT": "/var/lib/chat-kb/privacy-log-recipient.asc",
	}
	old := lookupEnv
	lookupEnv = func(k string) (string, bool) { v, ok := env[k]; return v, ok }
	t.Cleanup(func() { lookupEnv = old })
}

// The knowledge base roles refuse a wrong command line before they touch
// the database or the switch.
func TestKBRolesRefuseBadArguments(t *testing.T) {
	hash := strings.Repeat("ab", 32)
	for name, c := range map[string]struct {
		enabled string
		args    []string
		want    string
	}{
		"off":                     {"false", []string{"-role", "kb-switch", "-hold", "true"}, "KB_ENABLED is off"},
		"switch without a change": {"true", []string{"-role", "kb-switch"}, "give -state"},
		"switch sync and state":   {"true", []string{"-role", "kb-switch", "-sync", "-state", "chat"}, "give -state"},
		"switch bad hold":         {"true", []string{"-role", "kb-switch", "-hold", "maybe"}, "-hold must be true or false"},
		"restore without a key":   {"true", []string{"-role", "kb-restore", "-replay-only"}, "-gnupg-home"},
		"restore key and no key":  {"true", []string{"-role", "kb-restore", "-replay-only", "-gnupg-home", "/k", "-key-lost"}, "-gnupg-home"},
		"restore without a dump":  {"true", []string{"-role", "kb-restore", "-key-lost", "-objects", "/o"}, "give -dump"},
		"restore without objects": {"true", []string{"-role", "kb-restore", "-key-lost", "-dump", "/d"}, "give -dump"},
		"restore seq alone":       {"true", []string{"-role", "kb-restore", "-replay-only", "-key-lost", "-min-seq", "4"}, "-min-seq and -min-hash"},
		"restore hash alone":      {"true", []string{"-role", "kb-restore", "-replay-only", "-key-lost", "-min-hash", hash}, "-min-seq and -min-hash"},
		"restore bad hash":        {"true", []string{"-role", "kb-restore", "-replay-only", "-key-lost", "-min-seq", "4", "-min-hash", "zz"}, "64 hex digits"},
	} {
		t.Run(name, func(t *testing.T) {
			kbEnv(t, c.enabled)
			var stderr bytes.Buffer
			if code := run(c.args, &stderr); code != 1 {
				t.Fatalf("exit %d: %s", code, stderr.String())
			}
			if !strings.Contains(stderr.String(), c.want) {
				t.Fatalf("stderr %q, want %q", stderr.String(), c.want)
			}
			if strings.Contains(stderr.String(), "client-secret-value") {
				t.Fatal("a secret was printed")
			}
		})
	}
}
