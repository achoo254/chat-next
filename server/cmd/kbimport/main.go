// Command kbimport moves the previous knowledge base (kb-next) into the
// chat's schema kb, once (ADR 0035):
//
//	kbimport dry-run   -owner-sub S -files D -images D [-image-sums F] [-keep-public F] [-keep-links F] [-report F] [-review F]
//	kbimport import    -snapshot ID (the same flags)
//	kbimport verify    -files D -images D [-report F]
//	kbimport set-aside
//
// The chat's configuration comes from the environment (-env-file, as for the
// server; KB_ENABLED must be set). The source database is read from
// KB_IMPORT_SOURCE_URL, never from a flag, and only in a read-only
// transaction. dry-run writes nothing; import writes only while the switch is
// frozen, only into an empty schema kb and only from the snapshot -snapshot
// names; verify compares every imported table with the source and, in
// frozen, marks the import verified (the move to chat-read requires it);
// set-aside renames a void or broken import's schema kb_void_<unix seconds>
// and migrates a clean one (legacy or frozen only).
//
// The report (-report, default stdout) holds counts and hashes only. The
// review (-review, mode 0600) holds titles and the items that are not moved
// for the owner; keep it out of any repository.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"runtime"
	"time"

	"app.local/server/internal/config"
	"app.local/server/internal/kb"
	"app.local/server/internal/media"
	"app.local/server/internal/store"
	"github.com/jackc/pgx/v5"
)

// sourceEnv names the variable holding the source database URL.
const sourceEnv = "KB_IMPORT_SOURCE_URL"

func main() {
	os.Exit(run(context.Background(), os.Args[1:], os.LookupEnv, os.Stdout, os.Stderr))
}

type options struct {
	envFile, ownerSub, filesDir, imagesDir, imageSums, keepPublic, keepLinks, snapshot, report, review string
}

// run returns the exit code: 2 for usage errors, 1 for a failure or a check
// that did not pass, 3 when the import stops for the owner to decide.
func run(ctx context.Context, args []string, lookup config.Lookup, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		_, _ = fmt.Fprintln(stderr, "usage: kbimport dry-run|import|verify|set-aside [flags]")
		return 2
	}
	cmd := args[0]
	flags := flag.NewFlagSet("kbimport "+cmd, flag.ContinueOnError)
	flags.SetOutput(stderr)
	var o options
	flags.StringVar(&o.envFile, "env-file", "", "file of KEY=VALUE lines to load (never overrides set variables)")
	flags.StringVar(&o.ownerSub, "owner-sub", "", "IdP sub of the owner, who receives the system account's documents")
	flags.StringVar(&o.filesDir, "files", "", "files directory of the previous knowledge base (read only)")
	flags.StringVar(&o.imagesDir, "images", "", "content-img directory of the previous web build (read only)")
	flags.StringVar(&o.imageSums, "image-sums", "", "sha256sum list of the production content-img directory")
	flags.StringVar(&o.keepPublic, "keep-public", "", "file of document ids the owner approved to stay public though hidden")
	flags.StringVar(&o.keepLinks, "keep-links", "", "file of share link ids the owner approved to stay live")
	flags.StringVar(&o.snapshot, "snapshot", "", "import: the snapshot id the dry run reported and the owner approved")
	flags.StringVar(&o.report, "report", "", "file for the report (counts and hashes; default stdout)")
	flags.StringVar(&o.review, "review", "", "file for the owner's review (titles; mode 0600)")
	if err := flags.Parse(args[1:]); err != nil {
		return 2
	}
	switch cmd {
	case "dry-run", "import", "verify", "set-aside":
	default:
		_, _ = fmt.Fprintf(stderr, "unknown command %q\n", cmd)
		return 2
	}
	if o.envFile != "" {
		if err := config.LoadEnvFile(o.envFile); err != nil {
			_, _ = fmt.Fprintln(stderr, err)
			return 1
		}
	}
	logger := slog.New(slog.NewJSONHandler(stderr, nil)).With("command", "kbimport "+cmd)
	out, err := execute(ctx, cmd, o, lookup, logger)
	if out != nil {
		if werr := writeJSON(o.report, out, 0o644, stdout); werr != nil {
			_, _ = fmt.Fprintln(stderr, werr)
			return 1
		}
	}
	switch {
	case errors.Is(err, kb.ErrImportStop):
		_, _ = fmt.Fprintln(stderr, err)
		return 3
	case err != nil:
		_, _ = fmt.Fprintln(stderr, err)
		return 1
	}
	if v, ok := out["verify"].(kb.VerifyResult); ok && !v.OK {
		_, _ = fmt.Fprintln(stderr, "verification failed: see the problems in the report")
		return 1
	}
	return 0
}

// execute runs one command and returns its report.
func execute(ctx context.Context, cmd string, o options, lookup config.Lookup, logger *slog.Logger) (map[string]any, error) {
	cfg, err := config.Load(lookup)
	if err != nil {
		return nil, fmt.Errorf("invalid configuration:\n%w", err)
	}
	if !cfg.KBEnabled {
		return nil, errors.New("KB_ENABLED is off: there is no knowledge base to import into")
	}
	connect := func(ctx context.Context) (*pgx.Conn, error) { return pgx.Connect(ctx, cfg.DatabaseURL) }
	if cmd == "set-aside" {
		aside, err := kb.SetAsideImport(ctx, connect, cfg.KBStateFile, cfg.DatabaseURL, logger, now())
		if err != nil {
			return nil, err
		}
		return map[string]any{"command": cmd, "set_aside_as": aside}, nil
	}
	if o.filesDir == "" || o.imagesDir == "" {
		return nil, errors.New("give -files and -images")
	}
	srcURL, _ := lookup(sourceEnv)
	if srcURL == "" {
		return nil, fmt.Errorf("set %s to the source database (read only)", sourceEnv)
	}
	srcConn, err := pgx.Connect(ctx, srcURL)
	if err != nil {
		return nil, errors.New("cannot connect to the source database")
	}
	defer func() { _ = srcConn.Close(context.WithoutCancel(ctx)) }()

	st, err := store.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return nil, fmt.Errorf("database: %w", err)
	}
	defer st.Close()
	svc, err := kb.New(st.Pool(), cfg.TenantID, cfg.KBStateFile)
	if err != nil {
		return nil, err
	}
	objects, err := kbObjects(cfg)
	if err != nil {
		return nil, err
	}
	if err := svc.EnableFiles(kb.FilesConfig{Objects: objects, MinFreeBytes: cfg.Media.MinFreeBytes}); err != nil {
		return nil, err
	}

	started := time.Now()
	src := &source{conn: srcConn, filesDir: o.filesDir, images: o.imagesDir}
	snap, extra, err := src.read(ctx, o.review != "")
	if err != nil {
		return nil, err
	}
	if o.imageSums != "" {
		if err := checkImageSums(snap.Images, o.imageSums); err != nil {
			return nil, err
		}
	}
	readTime := time.Since(started)
	out := map[string]any{"command": cmd, "read_source_ms": readTime.Milliseconds()}
	sw, err := kb.ReadSwitch(cfg.KBStateFile)
	if err == nil {
		out["switch"] = map[string]any{"state": sw.State, "hold": sw.Hold, "epoch": sw.Epoch}
	} else {
		out["switch"] = err.Error()
	}
	defer func() { out["go_memory"] = memory() }()

	if cmd == "verify" {
		res, err := svc.VerifyImport(ctx, snap)
		out["snapshot"] = res.Snapshot
		out["verify"] = res
		out["verify_ms"] = time.Since(started).Milliseconds()
		return out, err
	}

	keepPublic, err := readIDs(o.keepPublic)
	if err != nil {
		return nil, fmt.Errorf("-keep-public: %w", err)
	}
	keepLinks, err := readIDs(o.keepLinks)
	if err != nil {
		return nil, fmt.Errorf("-keep-links: %w", err)
	}
	pol := kb.ImportPolicy{OwnerSub: o.ownerSub, KeepPublic: keepPublic, KeepLinks: keepLinks, At: now().UTC().Truncate(time.Microsecond)}
	var res kb.ImportResult
	if cmd == "dry-run" {
		res, err = svc.PlanImport(ctx, snap, pol)
	} else {
		if o.snapshot == "" {
			return nil, errors.New("give -snapshot: the id the dry run reported and the owner approved")
		}
		res, err = svc.Import(ctx, kb.ImportSource{Snapshot: snap, OpenFile: src.openFile, OpenImage: src.openImage}, pol, o.snapshot)
	}
	out["snapshot"] = res.Snapshot
	if err != nil {
		return out, err
	}
	out["summary"] = res.Summary
	out["policy"] = map[string]any{"keep_public": len(pol.KeepPublic), "keep_links": len(pol.KeepLinks), "at": pol.At}
	out["import_ms"] = res.Duration.Milliseconds()
	if state, err := svc.ImportState(ctx); err == nil {
		out["import_state"] = state
	}
	if o.review != "" {
		review := map[string]any{"snapshot": res.Snapshot, "review": res.Review, "not_moved": extra}
		if err := writeJSON(o.review, review, 0o600, nil); err != nil {
			return out, err
		}
	}
	return out, nil
}

// memory reports what the Go heap of this process reached.
func memory() map[string]uint64 {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return map[string]uint64{"sys_bytes": m.Sys, "heap_sys_bytes": m.HeapSys, "total_alloc_bytes": m.TotalAlloc}
}

// writeJSON writes v to path (with mode) or, without a path, to w.
func writeJSON(path string, v any, mode os.FileMode, w io.Writer) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	b = append(b, '\n')
	if path == "" {
		if w == nil {
			return nil
		}
		_, err := w.Write(b)
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if err := f.Chmod(mode); err != nil {
		_ = f.Close()
		return err
	}
	if _, err := f.Write(b); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}

// kbObjects opens the chat's media storage, where the knowledge base keeps
// its files under kb/ (as the server's kb-restore role does).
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
