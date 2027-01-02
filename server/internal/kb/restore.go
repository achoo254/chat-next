package kb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"app.local/server/internal/media"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// PGTools runs the PostgreSQL client programs of the same major version as
// the server (pg_restore, psql), from Bin (empty: the PATH).
type PGTools struct {
	Bin string
}

func (t PGTools) command(ctx context.Context, name string, args ...string) *exec.Cmd {
	if t.Bin != "" {
		name = filepath.Join(t.Bin, name)
	}
	return exec.CommandContext(ctx, name, args...)
}

func (t PGTools) output(ctx context.Context, name string, stdin io.Reader, args ...string) (string, error) {
	cmd := t.command(ctx, name, args...)
	cmd.Stdin = stdin
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("%s: %w: %s", name, err, strings.TrimSpace(stderr.String()))
	}
	return string(out), nil
}

// restoreCleanup removes, before the foreign keys come back, the rows of a
// restored schema kb that refer to accounts the present users table no
// longer has (the chat keeps every users row, so this is a guard). Objects
// of the files that go are queued; chat ids have no foreign key (a document
// stays when its source chat goes) and are left as they are.
const restoreCleanup = `
SET LOCAL search_path = pg_catalog;
CREATE TEMPORARY TABLE kb_restore_gone ON COMMIT DROP AS
	SELECT x.id FROM (
		SELECT owner_id AS id FROM kb.documents UNION SELECT owner_id FROM kb.files UNION SELECT owner_id FROM kb.collections
		UNION SELECT author_id FROM kb.versions UNION SELECT user_id FROM kb.pins UNION SELECT user_id FROM kb.reading_progress
		UNION SELECT user_id FROM kb.chat_sources UNION SELECT user_id FROM kb.chat_ai_snapshots UNION SELECT user_id FROM kb.memory_undos
		UNION SELECT user_id FROM kb.memory_settings
		UNION SELECT user_id FROM kb.operations UNION SELECT created_by FROM kb.share_links
	) x WHERE NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = x.id);
CREATE TEMPORARY TABLE kb_restore_docs ON COMMIT DROP AS
	SELECT id FROM kb.documents WHERE owner_id IN (SELECT id FROM kb_restore_gone)
	UNION SELECT document_id FROM kb.versions WHERE author_id IN (SELECT id FROM kb_restore_gone);
DELETE FROM kb.links WHERE source_id IN (SELECT id FROM kb_restore_docs) OR target_id IN (SELECT id FROM kb_restore_docs);
DELETE FROM kb.versions WHERE document_id IN (SELECT id FROM kb_restore_docs);
DELETE FROM kb.tags WHERE document_id IN (SELECT id FROM kb_restore_docs);
DELETE FROM kb.pins WHERE document_id IN (SELECT id FROM kb_restore_docs) OR user_id IN (SELECT id FROM kb_restore_gone);
DELETE FROM kb.reading_progress WHERE document_id IN (SELECT id FROM kb_restore_docs) OR user_id IN (SELECT id FROM kb_restore_gone);
DELETE FROM kb.chat_sources WHERE document_id IN (SELECT id FROM kb_restore_docs) OR user_id IN (SELECT id FROM kb_restore_gone);
DELETE FROM kb.memory_undos WHERE document_id IN (SELECT id FROM kb_restore_docs) OR user_id IN (SELECT id FROM kb_restore_gone);
DELETE FROM kb.share_links WHERE document_id IN (SELECT id FROM kb_restore_docs) OR created_by IN (SELECT id FROM kb_restore_gone);
DELETE FROM kb.article_images WHERE document_id IN (SELECT id FROM kb_restore_docs);
-- kb.takedowns came with migration 0010: a dump from before has none.
DO $$ BEGIN
	IF to_regclass('kb.takedowns') IS NOT NULL THEN
		DELETE FROM kb.takedowns WHERE document_id IN (SELECT id FROM kb_restore_docs);
	END IF;
END $$;
DELETE FROM kb.chat_ai_snapshots WHERE user_id IN (SELECT id FROM kb_restore_gone);
DELETE FROM kb.memory_settings WHERE user_id IN (SELECT id FROM kb_restore_gone);
-- kb.memory_sync_* came with migration 0013: a dump from before has none.
DO $$ BEGIN
	IF to_regclass('kb.memory_sync_machines') IS NOT NULL THEN
		DELETE FROM kb.memory_sync_machines WHERE user_id IN (SELECT id FROM kb_restore_gone);
		DELETE FROM kb.memory_sync_lease WHERE user_id IN (SELECT id FROM kb_restore_gone);
	END IF;
END $$;
-- kb.intel_items came with migration 0014: a dump from before has none.
DO $$ BEGIN
	IF to_regclass('kb.intel_items') IS NOT NULL THEN
		DELETE FROM kb.intel_items WHERE owner_id IN (SELECT id FROM kb_restore_gone);
	END IF;
END $$;
-- kb.intel_sources and kb.intel_reader came with migration 0015: a dump from before has none.
DO $$ BEGIN
	IF to_regclass('kb.intel_sources') IS NOT NULL THEN
		DELETE FROM kb.intel_sources WHERE owner_id IN (SELECT id FROM kb_restore_gone);
		DELETE FROM kb.intel_reader WHERE owner_id IN (SELECT id FROM kb_restore_gone);
	END IF;
END $$;
-- kb.intel_sources_settled came with migration 0016.
DO $$ BEGIN
	IF to_regclass('kb.intel_sources_settled') IS NOT NULL THEN
		DELETE FROM kb.intel_sources_settled WHERE owner_id IN (SELECT id FROM kb_restore_gone);
	END IF;
END $$;
-- kb.arch_* came with migration 0017.
DO $$ BEGIN
	IF to_regclass('kb.arch_items') IS NOT NULL THEN
		DELETE FROM kb.arch_items WHERE owner_id IN (SELECT id FROM kb_restore_gone);
		DELETE FROM kb.arch_sources WHERE owner_id IN (SELECT id FROM kb_restore_gone);
		DELETE FROM kb.arch_settings WHERE owner_id IN (SELECT id FROM kb_restore_gone);
		DELETE FROM kb.arch_joins WHERE owner_id IN (SELECT id FROM kb_restore_gone);
	END IF;
END $$;
-- kb.arch_notes came with migration 0020.
DO $$ BEGIN
	IF to_regclass('kb.arch_notes') IS NOT NULL THEN
		DELETE FROM kb.arch_notes WHERE owner_id IN (SELECT id FROM kb_restore_gone) OR document_id IN (SELECT id FROM kb_restore_docs);
	END IF;
END $$;
-- kb.ai_rules came with migration 0024.
DO $$ BEGIN
	IF to_regclass('kb.ai_rules') IS NOT NULL THEN
		DELETE FROM kb.ai_rules WHERE owner_id IN (SELECT id FROM kb_restore_gone);
	END IF;
END $$;
-- kb.ai_kit_* came with migration 0025.
DO $$ BEGIN
	IF to_regclass('kb.ai_kit_plugins') IS NOT NULL THEN
		DELETE FROM kb.ai_kit_versions WHERE owner_id IN (SELECT id FROM kb_restore_gone);
		DELETE FROM kb.ai_kit_plugins WHERE owner_id IN (SELECT id FROM kb_restore_gone);
		DELETE FROM kb.ai_kit_machines WHERE owner_id IN (SELECT id FROM kb_restore_gone);
		DELETE FROM kb.ai_kit_publish_lease WHERE owner_id IN (SELECT id FROM kb_restore_gone);
	END IF;
END $$;
-- kb.ai_reads and kb.ai_searches came with migration 0028.
DO $$ BEGIN
	IF to_regclass('kb.ai_reads') IS NOT NULL THEN
		DELETE FROM kb.ai_reads WHERE user_id IN (SELECT id FROM kb_restore_gone) OR document_id IN (SELECT id FROM kb_restore_docs);
		DELETE FROM kb.ai_searches WHERE user_id IN (SELECT id FROM kb_restore_gone);
	END IF;
END $$;
DELETE FROM kb.operations WHERE user_id IN (SELECT id FROM kb_restore_gone);
WITH gone AS (
	DELETE FROM kb.files WHERE owner_id IN (SELECT id FROM kb_restore_gone) OR document_id IN (SELECT id FROM kb_restore_docs)
	RETURNING object_key, tenant_id, upload_id
)
INSERT INTO public.kb_object_trash (object_key, tenant_id, upload_id) SELECT object_key, tenant_id, upload_id FROM gone
	ON CONFLICT (object_key) DO NOTHING;
DELETE FROM kb.documents WHERE id IN (SELECT id FROM kb_restore_docs);
UPDATE kb.documents SET collection_id = NULL WHERE collection_id IN (SELECT id FROM kb.collections WHERE owner_id IN (SELECT id FROM kb_restore_gone));
DELETE FROM kb.collections WHERE owner_id IN (SELECT id FROM kb_restore_gone);
`

// restoreHook sees the script before psql runs it (tests).
var restoreHook = func(script string) string { return script }

// RestoreSchema puts schema kb of dump (a pg_dump custom-format file of the
// whole chat database, such as the off-server backup's chat.dump) in place
// of the live one, in one transaction under the exclusive switch lock, and
// touches nothing outside schema kb but the object queue. The live schema
// is set aside as kb_void_<unix seconds>, not dropped (it is never served,
// an account deletion clears it, and it is dropped after
// VoidRetentionDays). Rows of accounts the chat no longer has go before the
// foreign keys come back. It returns the name of the set-aside schema.
//
// Afterwards schema kb holds an older privacy log mark than public.kb_anchor,
// so the knowledge base stays closed until Replay; run Migrate first when
// the dump is older than this binary.
func RestoreSchema(ctx context.Context, tools PGTools, dump, databaseURL string, now time.Time) (string, error) {
	if _, err := os.Stat(dump); err != nil {
		return "", fmt.Errorf("kb: restore: %w", err)
	}
	toc, err := tools.output(ctx, "pg_restore", nil, "-l", "-n", "kb", dump)
	if err != nil {
		return "", fmt.Errorf("kb: restore: %w", err)
	}
	var most, keys []string
	for line := range strings.Lines(toc) {
		if strings.HasPrefix(line, ";") {
			continue
		}
		if strings.Contains(line, " FK CONSTRAINT ") {
			keys = append(keys, line)
		} else {
			most = append(most, line)
		}
	}
	if len(most) == 0 {
		return "", errors.New("kb: restore: the dump holds no schema kb")
	}
	dir, err := os.MkdirTemp("", "kb-restore-")
	if err != nil {
		return "", fmt.Errorf("kb: restore: %w", err)
	}
	defer func() { _ = os.RemoveAll(dir) }()
	part := func(name string, lines []string) (string, error) {
		if len(lines) == 0 {
			return "", nil
		}
		list := filepath.Join(dir, name)
		if err := os.WriteFile(list, []byte(strings.Join(lines, "")), 0o600); err != nil {
			return "", fmt.Errorf("kb: restore: %w", err)
		}
		sql, err := tools.output(ctx, "pg_restore", nil, "-n", "kb", "--no-owner", "--no-privileges", "-L", list, "-f", "-", dump)
		if err != nil {
			return "", fmt.Errorf("kb: restore: %w", err)
		}
		return sql, nil
	}
	body, err := part("most", most)
	if err != nil {
		return "", err
	}
	fks, err := part("keys", keys)
	if err != nil {
		return "", err
	}
	aside := voidName(now)
	script := "SET lock_timeout = '30s';\n" +
		"SELECT pg_advisory_xact_lock(" + switchLock + ");\n" +
		"ALTER SCHEMA kb RENAME TO " + pgx.Identifier{aside}.Sanitize() + ";\n" +
		"CREATE SCHEMA kb;\n" + body + "\n" + restoreCleanup + "\n" + fks + "\n"
	if _, err := tools.output(ctx, "psql", strings.NewReader(restoreHook(script)),
		"-X", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-d", databaseURL); err != nil {
		return "", fmt.Errorf("kb: restore (nothing was changed): %w", err)
	}
	return aside, nil
}

// ObjectsRestore counts what RestoreObjects did.
type ObjectsRestore struct {
	// Present objects were already whole; Restored were written from the
	// backup.
	Present  int
	Restored int
}

// RestoreObjects makes every ready file of schema kb have its object: an
// object that is missing or differs from its SHA-256 is written again from
// dir, a folder of objects laid out like the media store
// (<prefix>/<first two characters, lower case>/<name>), as restore.py of the
// off-server backup leaves them. A copy is written as a new object, never in
// place, and only after its SHA-256 matched. Any object it cannot restore
// fails it, after the others were done.
func RestoreObjects(ctx context.Context, pool *pgxpool.Pool, objects media.Objects, dir string) (ObjectsRestore, error) {
	var res ObjectsRestore
	rows, err := pool.Query(ctx, `SELECT object_key, sha256 FROM kb.files WHERE state = 'ready' ORDER BY object_key`)
	if err != nil {
		return res, fmt.Errorf("kb: restore objects: %w", err)
	}
	type want struct{ key, sha string }
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (want, error) {
		var w want
		return w, r.Scan(&w.key, &w.sha)
	})
	if err != nil {
		return res, fmt.Errorf("kb: restore objects: %w", err)
	}
	var failed []string
	for _, w := range list {
		ok, err := objectMatches(ctx, objects, w.key, w.sha)
		if err != nil {
			return res, err
		}
		if ok {
			res.Present++
			continue
		}
		if err := restoreObject(ctx, objects, dir, w.key, w.sha); err != nil {
			failed = append(failed, fmt.Sprintf("%s: %v", w.key, err))
			continue
		}
		res.Restored++
	}
	if len(failed) > 0 {
		return res, fmt.Errorf("kb: restore objects: %d of %d could not be restored:\n%s", len(failed), len(list), strings.Join(failed, "\n"))
	}
	return res, nil
}

func objectMatches(ctx context.Context, objects media.Objects, key, sha string) (bool, error) {
	r, err := objects.Get(ctx, key, 0, -1)
	if errors.Is(err, media.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("kb: restore objects: %s: %w", key, err)
	}
	defer func() { _ = r.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, r); err != nil {
		return false, fmt.Errorf("kb: restore objects: %s: %w", key, err)
	}
	return hex.EncodeToString(h.Sum(nil)) == sha, nil
}

func restoreObject(ctx context.Context, objects media.Objects, dir, key, sha string) error {
	prefix, name, ok := strings.Cut(key, "/")
	if !ok || len(name) < 2 || strings.Contains(key, "..") {
		return errors.New("unexpected object key")
	}
	src, err := os.Open(filepath.Join(dir, prefix, strings.ToLower(name[:2]), name))
	if err != nil {
		return fmt.Errorf("not in the backup: %w", err)
	}
	defer func() { _ = src.Close() }()
	h := sha256.New()
	size, err := io.Copy(h, src)
	if err != nil {
		return err
	}
	if hex.EncodeToString(h.Sum(nil)) != sha {
		return errors.New("the backup copy differs from its SHA-256")
	}
	if _, err := src.Seek(0, io.SeekStart); err != nil {
		return err
	}
	uploadID, err := objects.CreateMultipart(ctx, key)
	if err != nil {
		return err
	}
	part, err := objects.UploadPart(ctx, key, uploadID, 1, src, size)
	if err == nil {
		err = objects.CompleteMultipart(ctx, key, uploadID, []media.Part{part})
	}
	if err != nil {
		_ = objects.AbortMultipart(context.WithoutCancel(ctx), key, uploadID)
		return err
	}
	return nil
}
