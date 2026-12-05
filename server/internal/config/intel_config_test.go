package config

import (
	"slices"
	"strings"
	"testing"
)

func TestLoadIntel(t *testing.T) {
	cfg, err := Load(lookupFrom(validEnv()))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.IntelEnabled || len(cfg.IntelOwnerIDs) != 0 {
		t.Fatalf("off by default: %v %v", cfg.IntelEnabled, cfg.IntelOwnerIDs)
	}

	env := validEnv()
	env["INTEL_ENABLED"] = "true"
	cfg, err = Load(lookupFrom(env))
	if err != nil || !cfg.IntelEnabled || len(cfg.IntelOwnerIDs) != 0 {
		t.Fatalf("enabled without owners: %v %v %v", cfg.IntelEnabled, cfg.IntelOwnerIDs, err)
	}
	env["INTEL_OWNER_IDS"] = " 7, 12,7,,"
	cfg, err = Load(lookupFrom(env))
	if err != nil || !slices.Equal(cfg.IntelOwnerIDs, []int64{7, 12}) {
		t.Fatalf("owners: %v %v", cfg.IntelOwnerIDs, err)
	}

	for name, c := range map[string]struct{ variable, value string }{
		"bad flag":       {"INTEL_ENABLED", "yes"},
		"not an id":      {"INTEL_OWNER_IDS", "7,abc"},
		"zero id":        {"INTEL_OWNER_IDS", "0"},
		"negative owner": {"INTEL_OWNER_IDS", "-3"},
	} {
		env := validEnv()
		env[c.variable] = c.value
		if _, err := Load(lookupFrom(env)); err == nil || !strings.Contains(err.Error(), c.variable) {
			t.Fatalf("%s: %v", name, err)
		}
	}
}
