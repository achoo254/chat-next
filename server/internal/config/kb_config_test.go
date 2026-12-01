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
	if cfg.KBEnabled || cfg.KBStateFile != "" {
		t.Fatalf("off by default: %v %q", cfg.KBEnabled, cfg.KBStateFile)
	}

	env := validEnv()
	env["KB_ENABLED"] = "true"
	env["KB_STATE_FILE"] = "/var/lib/chat-kb/switch.json"
	cfg, err = Load(lookupFrom(env))
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.KBEnabled || cfg.KBStateFile != "/var/lib/chat-kb/switch.json" {
		t.Fatalf("got %v %q", cfg.KBEnabled, cfg.KBStateFile)
	}

	for name, c := range map[string]struct{ enabled, file, wantVar string }{
		"enabled without a file": {"true", "", "KB_STATE_FILE"},
		"relative file":          {"false", "switch.json", "KB_STATE_FILE"},
		"unclean file":           {"true", "/var/lib/../switch.json", "KB_STATE_FILE"},
		"bad flag":               {"yes", "/var/lib/chat-kb/switch.json", "KB_ENABLED"},
	} {
		env := validEnv()
		env["KB_ENABLED"] = c.enabled
		env["KB_STATE_FILE"] = c.file
		_, err := Load(lookupFrom(env))
		if err == nil || !strings.Contains(err.Error(), c.wantVar) {
			t.Fatalf("%s: %v", name, err)
		}
		if c.file != "" && strings.Contains(err.Error(), c.file) {
			t.Fatalf("%s: the error shows the value: %v", name, err)
		}
	}
}
