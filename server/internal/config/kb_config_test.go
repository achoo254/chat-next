package config

import (
	"strings"
	"testing"
)

func TestLoadKnowledgeBase(t *testing.T) {
	cfg, err := Load(lookupFrom(validEnv()))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.KBEnabled || cfg.KBStateFile != "" || cfg.KBPrivacyLogDir != "" || cfg.KBPrivacyLogRecipient != "" {
		t.Fatalf("off by default: %+v", cfg)
	}

	enabled := func() map[string]string {
		env := validEnv()
		env["KB_ENABLED"] = "true"
		env["KB_STATE_FILE"] = "/var/lib/chat-kb/switch.json"
		env["KB_PRIVACY_LOG_DIR"] = "/var/lib/chat-kb/privacy-log"
		env["KB_PRIVACY_LOG_RECIPIENT"] = "/var/lib/chat-kb/privacy-log-recipient.asc"
		return env
	}
	cfg, err = Load(lookupFrom(enabled()))
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.KBEnabled || cfg.KBStateFile != "/var/lib/chat-kb/switch.json" || cfg.KBPrivacyLogDir != "/var/lib/chat-kb/privacy-log" ||
		cfg.KBPrivacyLogRecipient != "/var/lib/chat-kb/privacy-log-recipient.asc" {
		t.Fatalf("got %+v", cfg)
	}

	for name, c := range map[string]struct{ variable, value, wantVar string }{
		"enabled without a file":       {"KB_STATE_FILE", "", "KB_STATE_FILE"},
		"relative file":                {"KB_STATE_FILE", "switch.json", "KB_STATE_FILE"},
		"unclean file":                 {"KB_STATE_FILE", "/var/lib/../switch.json", "KB_STATE_FILE"},
		"bad flag":                     {"KB_ENABLED", "yes", "KB_ENABLED"},
		"enabled without a log":        {"KB_PRIVACY_LOG_DIR", "", "KB_PRIVACY_LOG_DIR"},
		"relative log":                 {"KB_PRIVACY_LOG_DIR", "privacy-log", "KB_PRIVACY_LOG_DIR"},
		"enabled without a recipient":  {"KB_PRIVACY_LOG_RECIPIENT", "", "KB_PRIVACY_LOG_RECIPIENT"},
		"unclean recipient":            {"KB_PRIVACY_LOG_RECIPIENT", "/srv/./key.asc", "KB_PRIVACY_LOG_RECIPIENT"},
		"Tika off the loopback":        {"KB_TIKA_URL", "http://tika.example:9998", "KB_TIKA_URL"},
		"Tika over https":              {"KB_TIKA_URL", "https://127.0.0.1:9998", "KB_TIKA_URL"},
		"log kept less than the dumps": {"KB_PRIVACY_LOG_KEEP_DAYS", "13", "KB_PRIVACY_LOG_KEEP_DAYS"},
		"log retention not a number":   {"KB_PRIVACY_LOG_KEEP_DAYS", "ninety", "KB_PRIVACY_LOG_KEEP_DAYS"},
		"Office editor over http":      {"KB_OFFICE_ORIGIN", "http://office.example", "KB_OFFICE_ORIGIN"},
		"Office editor with a path":    {"KB_OFFICE_ORIGIN", "https://office.example/editor", "KB_OFFICE_ORIGIN"},
		"share site over http":         {"KB_SHARE_ORIGIN", "http://kb.example", "KB_SHARE_ORIGIN"},
		"share site with a path":       {"KB_SHARE_ORIGIN", "https://kb.example/d", "KB_SHARE_ORIGIN"},
	} {
		env := enabled()
		env[c.variable] = c.value
		_, err := Load(lookupFrom(env))
		if err == nil || !strings.Contains(err.Error(), c.wantVar) {
			t.Fatalf("%s: %v", name, err)
		}
		if c.value != "" && strings.Contains(err.Error(), c.value) {
			t.Fatalf("%s: the error shows the value: %v", name, err)
		}
	}
	if cfg.KBPrivacyLogKeepDays != 90 {
		t.Fatalf("log retention by default: %d", cfg.KBPrivacyLogKeepDays)
	}
	kept := enabled()
	kept["KB_PRIVACY_LOG_KEEP_DAYS"] = "14"
	if cfg, err := Load(lookupFrom(kept)); err != nil || cfg.KBPrivacyLogKeepDays != 14 {
		t.Fatalf("log retention: %d %v", cfg.KBPrivacyLogKeepDays, err)
	}
	withTika := enabled()
	withTika["KB_TIKA_URL"] = "http://127.0.0.1:9998"
	if cfg, err := Load(lookupFrom(withTika)); err != nil || cfg.KBTikaURL != "http://127.0.0.1:9998" {
		t.Fatalf("Tika: %q %v", cfg.KBTikaURL, err)
	}
	withOffice := enabled()
	withOffice["KB_OFFICE_ORIGIN"] = "https://office.example"
	if cfg, err := Load(lookupFrom(withOffice)); err != nil || cfg.KBOfficeOrigin != "https://office.example" {
		t.Fatalf("Office editor: %q %v", cfg.KBOfficeOrigin, err)
	}
	withShare := enabled()
	withShare["KB_SHARE_ORIGIN"] = "https://KB.example"
	if cfg, err := Load(lookupFrom(withShare)); err != nil || cfg.KBShareOrigin != "https://kb.example" {
		t.Fatalf("share site: %q %v", cfg.KBShareOrigin, err)
	}
	withShare["KB_SHARE_ORIGIN"] = strings.TrimSuffix(withShare["CHAT_PUBLIC_URL"], "/")
	if _, err := Load(lookupFrom(withShare)); err == nil || !strings.Contains(err.Error(), "KB_SHARE_ORIGIN") {
		t.Fatalf("share site on the chat's host: %v", err)
	}
	withViewer := enabled()
	withViewer["KB_SHARE_ORIGIN"] = "https://kb.example"
	withViewer["KB_OFFICE_VIEWER_ORIGIN"] = "https://View.example-other"
	if cfg, err := Load(lookupFrom(withViewer)); err != nil || cfg.KBViewerOrigin != "https://view.example-other" {
		t.Fatalf("Office viewer: %q %v", cfg.KBViewerOrigin, err)
	}
	for name, bad := range map[string]string{"share host": "https://KB.example", "chat host": strings.TrimSuffix(withViewer["CHAT_PUBLIC_URL"], "/"),
		"http": "http://view.example-other", "path": "https://view.example-other/o"} {
		withViewer["KB_OFFICE_VIEWER_ORIGIN"] = bad
		if _, err := Load(lookupFrom(withViewer)); err == nil || !strings.Contains(err.Error(), "KB_OFFICE_VIEWER_ORIGIN") {
			t.Fatalf("viewer on %s: %v", name, err)
		}
	}
	noShare := enabled()
	noShare["KB_OFFICE_VIEWER_ORIGIN"] = "https://view.example-other"
	if _, err := Load(lookupFrom(noShare)); err == nil || !strings.Contains(err.Error(), "KB_OFFICE_VIEWER_ORIGIN") {
		t.Fatalf("viewer without the share site: %v", err)
	}
	offShare := validEnv()
	offShare["KB_SHARE_ORIGIN"] = "https://kb.example"
	if _, err := Load(lookupFrom(offShare)); err == nil || !strings.Contains(err.Error(), "KB_SHARE_ORIGIN") {
		t.Fatalf("share site without the knowledge base: %v", err)
	}
	// Off, a bad path is still refused; a missing one is fine.
	env := validEnv()
	env["KB_PRIVACY_LOG_DIR"] = "relative"
	if _, err := Load(lookupFrom(env)); err == nil || !strings.Contains(err.Error(), "KB_PRIVACY_LOG_DIR") {
		t.Fatalf("relative log directory while off: %v", err)
	}
}
