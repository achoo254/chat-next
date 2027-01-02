package kb

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// Retention of what the knowledge base keeps for a while.
const (
	// TrashDays is how long a document stays in the trash before it is
	// deleted for good.
	TrashDays = 30
	// operationDays is how long an operation id is remembered.
	operationDays = 30
	// purgeBatch is how many documents one purge transaction deletes.
	purgeBatch = 100
)

const day = 24 * time.Hour

// TrashDocument moves v's document to the trash. Its live share links stop
// for good (restoring it does not bring them back); its scope stays. It is
// logged (EventTrash, with its time): a restored copy keeps it in the trash
// and its 30 days running.
func (s *Service) TrashDocument(ctx context.Context, v Viewer, id, opID string) (Document, error) {
	return s.trashDocument(ctx, v, id, opID, false)
}

// trashDocument is TrashDocument; for ai, the document must be one AI may
// touch and not shared: trashing stops its links, which only its owner
// does.
func (s *Service) trashDocument(ctx context.Context, v Viewer, id, opID string, ai bool) (Document, error) {
	req := struct {
		ID string `json:"id"`
	}{id}
	return writeOnceLogged(ctx, s, v, opID, "trash_document", req, func(tx pgx.Tx, rec *recorder) (Document, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return Document{}, err
		}
		if ai {
			if err := s.aiChangeable(ctx, tx, d); err != nil {
				return Document{}, err
			}
		}
		if err := s.moveToTrash(ctx, tx, rec, []string{d.ID}); err != nil {
			return Document{}, err
		}
		return s.reload(ctx, tx, d.ID)
	})
}

// moveToTrash puts documents ids (of the writer, locked by the caller) in the
// trash now and stops their live share links, recording EventTrash for each.
func (s *Service) moveToTrash(ctx context.Context, tx pgx.Tx, rec *recorder, ids []string) error {
	now := s.now()
	for _, id := range ids {
		rec.record(Event{Kind: EventTrash, Doc: id, At: now.Unix()})
	}
	if _, err := tx.Exec(ctx, `UPDATE kb.documents SET deleted_at = $2 WHERE id = ANY($1::uuid[])`, ids, now); err != nil {
		return fmt.Errorf("kb: trash document: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE kb.share_links SET revoked_at = $2 WHERE document_id = ANY($1::uuid[]) AND revoked_at IS NULL`, ids, now); err != nil {
		return fmt.Errorf("kb: trash document: %w", err)
	}
	return nil
}

// RestoreFromTrash takes v's document out of the trash, as it was (scope,
// collection and publication unchanged; share links stay revoked).
func (s *Service) RestoreFromTrash(ctx context.Context, v Viewer, id, opID string) (Document, error) {
	return s.restoreFromTrash(ctx, v, id, opID, false)
}

// restoreFromTrash is RestoreFromTrash; for ai, the document must be one AI
// may touch and not public: restoring would publish it again.
func (s *Service) restoreFromTrash(ctx context.Context, v Viewer, id, opID string, ai bool) (Document, error) {
	req := struct {
		ID string `json:"id"`
	}{id}
	return writeOnce(ctx, s, v, opID, "restore_from_trash", req, func(tx pgx.Tx) (Document, error) {
		d, err := s.ownDocument(ctx, tx, v, id, trashed)
		if err != nil {
			return Document{}, err
		}
		if ai {
			if err := s.aiChangeable(ctx, tx, d); err != nil {
				return Document{}, err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.documents SET deleted_at = NULL, trash_reason = NULL, trash_kept_id = NULL WHERE id = $1`, d.ID); err != nil {
			return Document{}, fmt.Errorf("kb: restore document: %w", err)
		}
		return s.reload(ctx, tx, d.ID)
	})
}

// ListTrash returns v's own documents in the trash, the latest first.
func (s *Service) ListTrash(ctx context.Context, v Viewer) ([]Document, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	var out []Document
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT `+documentColumns+` FROM kb.documents d
			WHERE d.tenant_id = $1 AND d.owner_id = $2 AND d.deleted_at IS NOT NULL
			ORDER BY d.deleted_at DESC, d.id`, sc.tenantID, sc.viewer)
		if err != nil {
			return fmt.Errorf("kb: list trash: %w", err)
		}
		out, err = scanDocuments(rows)
		return err
	})
	return out, err
}

// PurgeFromTrash deletes v's document in the trash for good, before its 30
// days are up: its versions, tags, pins, links, sources, reading positions
// and files go with it. The files' objects are deleted after the commit
// (CollectObjects); while a backup runs they wait in the queue. It is
// logged (EventPurge): a restored copy loses the document again.
func (s *Service) PurgeFromTrash(ctx context.Context, v Viewer, id, opID string) error {
	req := struct {
		ID string `json:"id"`
	}{id}
	_, err := writeOnceLogged(ctx, s, v, opID, "purge_document", req, func(tx pgx.Tx, rec *recorder) (bool, error) {
		d, err := s.ownDocument(ctx, tx, v, id, trashed)
		if err != nil {
			return false, err
		}
		rec.record(Event{Kind: EventPurge, Doc: d.ID, At: s.now().Unix()})
		return true, deleteDocuments(ctx, tx, s.tenantID, []string{d.ID})
	})
	if err != nil {
		return err
	}
	// The purge stands; objects left now go on a later run.
	_, _ = s.CollectObjects(ctx)
	return nil
}

// deleteDocuments deletes documents ids and everything that refers to
// them, and queues the objects of their files for deletion (after the
// rows, by CollectObjects). The foreign keys cascade too; the explicit
// deletes keep the purge independent of them.
func deleteDocuments(ctx context.Context, tx pgx.Tx, tenantID string, ids []string) error {
	for _, q := range []string{
		`DELETE FROM kb.links WHERE source_id = ANY($1::uuid[]) OR target_id = ANY($1::uuid[])`,
		`DELETE FROM kb.versions WHERE document_id = ANY($1::uuid[])`,
		`DELETE FROM kb.tags WHERE document_id = ANY($1::uuid[])`,
		`DELETE FROM kb.pins WHERE document_id = ANY($1::uuid[])`,
		`DELETE FROM kb.reading_progress WHERE document_id = ANY($1::uuid[])`,
		`DELETE FROM kb.chat_sources WHERE document_id = ANY($1::uuid[])`,
		`DELETE FROM kb.memory_undos WHERE document_id = ANY($1::uuid[])`,
		`DELETE FROM kb.share_links WHERE document_id = ANY($1::uuid[])`,
		`DELETE FROM kb.article_images WHERE document_id = ANY($1::uuid[])`,
	} {
		if _, err := tx.Exec(ctx, q, ids); err != nil {
			return fmt.Errorf("kb: purge: %w", err)
		}
	}
	// Versions and images no longer refer to the files: they go next.
	if _, err := trashFiles(ctx, tx, `document_id = ANY($2::uuid[])`, tenantID, ids); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM kb.documents WHERE id = ANY($1::uuid[])`, ids); err != nil {
		return fmt.Errorf("kb: purge: %w", err)
	}
	return nil
}

// PurgeResult counts what one run of PurgeExpired deleted.
type PurgeResult struct {
	Documents  int
	Undos      int
	Operations int
	// PendingFiles are files whose write never finished (queued with
	// their objects); Objects the stored objects deleted.
	PendingFiles int
	Objects      int
	// Accounts are deleted accounts whose data went now; Voids the
	// set-aside schemas dropped.
	Accounts int
	Voids    int
}

// purgeHook is called after each committed purge batch (tests).
var purgeHook = func(int) error { return nil }

// PurgeExpired is the daily housekeeping: it deletes for good the documents
// in the trash for TrashDays or more, in batches of their own transactions,
// then the memory undo tokens, the operation ids and the counts of AI reads
// past their time. It logs nothing: a document leaves the trash here only once the
// time of its logged EventTrash is TrashDays old, which a restored copy
// keeps, so the same run deletes it there too. It also deletes the data a
// deleted account left (sweepDeletedAccounts) and drops set-aside schemas
// past their time (dropExpiredVoids).
// Interrupted, it leaves whole batches done and the next run goes on
// from there. Files whose write never finished go too, and the queued
// objects of deleted files are deleted while no backup runs. It writes only
// while the switch accepts content writes.
func (s *Service) PurgeExpired(ctx context.Context) (PurgeResult, error) {
	var res PurgeResult
	var err error
	if res.Accounts, err = s.sweepDeletedAccounts(ctx); err != nil {
		return res, err
	}
	if res.Voids, err = s.dropExpiredVoids(ctx); err != nil {
		return res, err
	}
	now := s.now()
	cutoff := now.Add(-TrashDays * day)
	for {
		var n int
		err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
			rows, err := tx.Query(ctx, `
				SELECT id::text FROM kb.documents
				WHERE tenant_id = $1 AND deleted_at IS NOT NULL AND deleted_at <= $2
				ORDER BY deleted_at, id LIMIT $3 FOR UPDATE SKIP LOCKED`, s.tenantID, cutoff, purgeBatch)
			if err != nil {
				return fmt.Errorf("kb: purge: %w", err)
			}
			ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
			if err != nil {
				return fmt.Errorf("kb: purge: %w", err)
			}
			n = len(ids)
			if n == 0 {
				return nil
			}
			return deleteDocuments(ctx, tx, s.tenantID, ids)
		})
		if err != nil {
			return res, err
		}
		res.Documents += n
		if n == 0 {
			break
		}
		if err := purgeHook(res.Documents); err != nil {
			return res, err
		}
		if n < purgeBatch {
			break
		}
	}
	err = s.write(ctx, OpContent, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `
			DELETE FROM kb.memory_undos u USING kb.documents d
			WHERE u.document_id = d.id AND d.tenant_id = $1 AND u.expires_at <= $2`, s.tenantID, now)
		if err != nil {
			return fmt.Errorf("kb: purge undos: %w", err)
		}
		res.Undos = int(tag.RowsAffected())
		tag, err = tx.Exec(ctx, `
			DELETE FROM kb.operations o USING public.users u
			WHERE o.user_id = u.id AND u.tenant_id = $1 AND o.created_at <= $2`, s.tenantID, now.Add(-operationDays*day))
		if err != nil {
			return fmt.Errorf("kb: purge operations: %w", err)
		}
		res.Operations = int(tag.RowsAffected())
		return purgeAIReads(ctx, tx, s.tenantID, now)
	})
	if err != nil {
		return res, err
	}
	if res.PendingFiles, err = s.trashPendingFiles(ctx); err != nil {
		return res, err
	}
	res.Objects, err = s.CollectObjects(ctx)
	return res, err
}
