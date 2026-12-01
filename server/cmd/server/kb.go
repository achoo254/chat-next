package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"app.local/server/internal/config"
	"app.local/server/internal/kb"
	"app.local/server/internal/media"
	"app.local/server/internal/store"
	"github.com/jackc/pgx/v5"
)

// kbFlags are the options of the knowledge base roles (ADR 0035).
type kbFlags struct {
	// kb-switch
	state string
	hold  string
	sync  bool
	// kb-restore
	dump       string
	objects    string
	gnupgHome  string
	keyLost    bool
	minSeq     int64
	minHash    string
	replayOnly bool
	pgBin      string
}

func loadKBConfig(stderr io.Writer) (config.Config, bool) {
	cfg, err := config.Load(lookupEnv)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "invalid configuration:\n%v\n", err)
		return cfg, false
	}
	if !cfg.KBEnabled {
		_, _ = fmt.Fprintln(stderr, "KB_ENABLED is off: the knowledge base roles do nothing")
		return cfg, false
	}
	return cfg, true
}

func connector(url string) kb.Connect {
	return func(ctx context.Context) (*pgx.Conn, error) { return pgx.Connect(ctx, url) }
}

// runKBSwitch changes the knowledge base switch: -state moves it, -hold
// true|false sets the hold, -sync only brings the database anchor up to
// the file (after a change cut short, or a restore once the privacy log is
// applied).
func runKBSwitch(ctx context.Context, f kbFlags, stderr io.Writer) int {
	cfg, ok := loadKBConfig(stderr)
	if !ok {
		return 1
	}
	connect := connector(cfg.DatabaseURL)
	switch {
	case f.sync && f.state == "" && f.hold == "":
		if err := kb.Sync(ctx, connect, cfg.KBStateFile); err != nil {
			_, _ = fmt.Fprintln(stderr, err)
			return 1
		}
	case !f.sync && (f.state != "" || f.hold != ""):
		if f.hold != "" && f.hold != "true" && f.hold != "false" {
			_, _ = fmt.Fprintln(stderr, "-hold must be true or false")
			return 1
		}
		err := kb.Change(ctx, connect, cfg.KBStateFile, func(sw kb.Switch) (kb.Switch, error) {
			if f.state != "" {
				sw.State = kb.State(f.state)
			}
			if f.hold != "" {
				sw.Hold = f.hold == "true"
			}
			return sw, nil
		})
		if err != nil {
			_, _ = fmt.Fprintln(stderr, err)
			return 1
		}
	default:
		_, _ = fmt.Fprintln(stderr, "give -state and/or -hold, or -sync alone")
		return 1
	}
	sw, err := kb.ReadSwitch(cfg.KBStateFile)
	if err != nil {
		_, _ = fmt.Fprintln(stderr, err)
		return 1
	}
	_, _ = fmt.Fprintf(stderr, "knowledge base switch: state %s, hold %t, epoch %d\n", sw.State, sw.Hold, sw.Epoch)
	return 0
}

// runKBRestore restores the knowledge base alone and applies the privacy
// log. It sets the hold first and leaves it on: once the report says the
// knowledge base is open, the owner lifts it with -role kb-switch -hold
// false. With -replay-only it applies the log to a database restored whole
// by other means (restore.py of the off-server backup).
func runKBRestore(ctx context.Context, f kbFlags, logger *slog.Logger, stderr io.Writer) int {
	cfg, ok := loadKBConfig(stderr)
	if !ok {
		return 1
	}
	fail := func(format string, args ...any) int {
		_, _ = fmt.Fprintf(stderr, format+"\n", args...)
		return 1
	}
	if (f.gnupgHome == "") == !f.keyLost {
		return fail("give -gnupg-home with the secret key of the privacy log, or -key-lost when that key is gone")
	}
	if !f.replayOnly && (f.dump == "" || f.objects == "") {
		return fail("give -dump (the chat database dump) and -objects (its objects folder), or -replay-only")
	}
	var minHash []byte
	if f.minHash != "" {
		var err error
		if minHash, err = hex.DecodeString(f.minHash); err != nil || len(minHash) != 32 {
			return fail("-min-hash must be 64 hex digits")
		}
	}
	if f.minSeq < 0 || (f.minSeq == 0) != (minHash == nil) {
		return fail("give -min-seq and -min-hash together (the mark of the off-server copy of the privacy log)")
	}
	connect := connector(cfg.DatabaseURL)
	// A whole restore may leave the anchor behind the file: bring it up
	// first (never past the file), then hold sharing and AI.
	if err := kb.Sync(ctx, connect, cfg.KBStateFile); err != nil {
		return fail("sync the switch: %v", err)
	}
	sw, err := kb.ReadSwitch(cfg.KBStateFile)
	if err != nil {
		return fail("%v", err)
	}
	if !sw.Hold {
		if err := kb.Change(ctx, connect, cfg.KBStateFile, func(s kb.Switch) (kb.Switch, error) { s.Hold = true; return s, nil }); err != nil {
			return fail("set the hold: %v", err)
		}
	}
	st, err := store.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return fail("database: %v", err)
	}
	defer st.Close()
	if !f.replayOnly {
		aside, err := kb.RestoreSchema(ctx, kb.PGTools{Bin: f.pgBin}, f.dump, cfg.DatabaseURL, time.Now())
		if err != nil {
			return fail("%v", err)
		}
		logger.Info("schema kb restored; the previous one is set aside", "schema", aside)
		if err := kb.Migrate(ctx, cfg.DatabaseURL, logger); err != nil {
			return fail("%v", err)
		}
		objects, err := kbObjects(cfg)
		if err != nil {
			return fail("%v", err)
		}
		res, err := kb.RestoreObjects(ctx, st.Pool(), objects, f.objects)
		logger.Info("knowledge base files", "present", res.Present, "restored", res.Restored)
		if err != nil {
			return fail("%v; the knowledge base stays held", err)
		}
	}
	rep, err := kb.Replay(ctx, st.Pool(), cfg.TenantID, kb.LogConfig{Dir: cfg.KBPrivacyLogDir, Recipient: cfg.KBPrivacyLogRecipient},
		kb.ReplayOptions{GnupgHome: f.gnupgHome, KBOnly: !f.replayOnly, MinSeq: f.minSeq, MinHash: minHash})
	out, _ := json.MarshalIndent(rep, "", "  ")
	_, _ = fmt.Fprintf(stderr, "%s\n", out)
	if err != nil {
		return fail("the privacy log was not applied, nothing of it changed: %v", err)
	}
	if !rep.Open {
		return fail("the knowledge base stays closed: %s", rep.Closed)
	}
	_, _ = fmt.Fprintln(stderr, "the privacy log is applied; check, then lift the hold: server -role kb-switch -hold false")
	return 0
}

// kbObjects opens the object storage of the chat's media, where the
// knowledge base keeps its files under kb/ (as newMedia does in package
// api).
func kbObjects(cfg config.Config) (media.Objects, error) {
	m := cfg.Media
	if m == nil {
		return nil, errors.New("no media storage is configured: the knowledge base files live there")
	}
	if m.Storage == config.StorageS3 {
		return media.NewS3(media.S3Config{
			Endpoint: m.Endpoint, PublicEndpoint: m.PublicEndpoint, Region: m.Region, Bucket: m.Bucket,
			AccessKey: m.AccessKey, SecretKey: m.SecretKey, PathStyle: m.PathStyle, Prefix: m.Prefix,
		})
	}
	return media.NewFilesystem(m.Root)
}
