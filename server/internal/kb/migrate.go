package kb

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/lock"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// versionTable records the knowledge base migrations inside schema kb. A
// table shared with the chat's own set would survive a rebuild of the
// schema, and goose would then skip creating the tables without an error.
const versionTable = "kb.goose_db_version"

// errNoSchema: the chat migrations that create schema kb did not run yet.
var errNoSchema = errors.New("kb: schema kb does not exist; run the chat migrations first")

// Migrate applies every pending knowledge base migration. Schema kb comes
// from the chat's own migrations (store.Migrate), which must run first. The
// same session locker as the chat set serializes concurrent runs.
func Migrate(ctx context.Context, databaseURL string, logger *slog.Logger) error {
	cfg, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		return errors.New("kb: invalid database URL")
	}
	db := stdlib.OpenDB(*cfg)
	defer func() { _ = db.Close() }()

	var exists bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'kb')`).Scan(&exists); err != nil {
		return fmt.Errorf("kb: migrate: %w", err)
	}
	if !exists {
		return errNoSchema
	}
	set, err := fs.Sub(migrationsFS, "migrations")
	if err != nil {
		return fmt.Errorf("kb: migrations: %w", err)
	}
	locker, err := lock.NewPostgresSessionLocker()
	if err != nil {
		return fmt.Errorf("kb: migration locker: %w", err)
	}
	provider, err := goose.NewProvider(goose.DialectPostgres, db, set,
		goose.WithSessionLocker(locker),
		goose.WithDisableGlobalRegistry(true),
		goose.WithTableName(versionTable),
	)
	if err != nil {
		return fmt.Errorf("kb: migration provider: %w", err)
	}
	results, err := provider.Up(ctx)
	if err != nil {
		return fmt.Errorf("kb: migrate: %w", err)
	}
	for _, r := range results {
		logger.Info("kb migration applied", "version", r.Source.Version, "path", r.Source.Path, "duration", r.Duration)
	}
	return nil
}
