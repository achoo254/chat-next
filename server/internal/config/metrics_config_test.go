package config

import (
	"slices"
	"strings"
	"testing"
)

func TestLoadMetrics(t *testing.T) {
	cfg, err := Load(lookupFrom(validEnv()))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.MetricsEnabled || len(cfg.MetricsOwnerIDs) != 0 {
		t.Fatalf("off by default: %v %v", cfg.MetricsEnabled, cfg.MetricsOwnerIDs)
	}

	env := validEnv()
	env["METRICS_ENABLED"] = "true"
	cfg, err = Load(lookupFrom(env))
	if err != nil || !cfg.MetricsEnabled || len(cfg.MetricsOwnerIDs) != 0 {
		t.Fatalf("enabled without owners: %v %v %v", cfg.MetricsEnabled, cfg.MetricsOwnerIDs, err)
	}
	env["METRICS_OWNER_IDS"] = " 7, 12,7,,"
	cfg, err = Load(lookupFrom(env))
	if err != nil || !slices.Equal(cfg.MetricsOwnerIDs, []int64{7, 12}) {
		t.Fatalf("owners: %v %v", cfg.MetricsOwnerIDs, err)
	}

	for name, c := range map[string]struct{ variable, value string }{
		"bad flag":       {"METRICS_ENABLED", "yes"},
		"not an id":      {"METRICS_OWNER_IDS", "7,abc"},
		"zero id":        {"METRICS_OWNER_IDS", "0"},
		"id above 2^53":  {"METRICS_OWNER_IDS", "9007199254740992"},
		"negative owner": {"METRICS_OWNER_IDS", "-3"},
	} {
		env := validEnv()
		env[c.variable] = c.value
		if _, err := Load(lookupFrom(env)); err == nil || !strings.Contains(err.Error(), c.variable) {
			t.Fatalf("%s: %v", name, err)
		}
	}
}
