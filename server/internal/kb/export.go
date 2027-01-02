package kb

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strconv"

	"github.com/jackc/pgx/v5"
)

// ExportSink receives the knowledge base part of an account's data export
// (package privacy writes it into the export ZIP).
type ExportSink interface {
	// Text opens a compressed text entry.
	Text(name string) (io.Writer, error)
	// File opens a stored entry for a file of size bytes; ok is false when
	// the export's size cap leaves it out.
	File(name string, size int64) (w io.Writer, ok bool, err error)
}

// exportParts are the metadata files of the export, each one JSON array the
// database builds from the account's own rows, without the columns that
// only serve the server (token hashes, request hashes).
var exportParts = []struct{ name, sql string }{
	{"kb/documents.json", `SELECT coalesce(jsonb_agg(jsonb_build_object(
		'id', d.id, 'title', d.title, 'scope', d.scope, 'collection_id', d.collection_id,
		'former_collections', coalesce(d.former_collections, '[]'::jsonb), 'kind', d.kind, 'lang', d.lang,
		'translation_group_id', d.translation_group_id, 'is_public', d.is_public, 'indexable', d.indexable,
		'hidden_from_ai', d.hidden_from_ai, 'author_name', d.author_name, 'sort_order', d.sort_order,
		'created_at', d.created_at, 'updated_at', d.updated_at, 'in_trash_since', d.deleted_at,
		'origin', d.origin, 'origin_ref', d.origin_ref, 'ai_model', d.ai_model, 'confidence', d.confidence, 'reviewed_at', d.reviewed_at,
		'classification', d.classification, 'classification_by', d.classification_by, 'classification_meta', d.classification_meta,
		'trash_reason', d.trash_reason, 'trash_kept_id', d.trash_kept_id,
		'tags', ARRAY(SELECT t.tag FROM kb.tags t WHERE t.document_id = d.id ORDER BY t.tag),
		'versions', (SELECT coalesce(jsonb_agg(jsonb_build_object('version', v.version, 'title', v.title, 'via', v.via,
			'ai_made', v.ai_made, 'summary', v.summary, 'restored_from', v.restored_from, 'content_hash', v.content_hash,
			'file_id', v.file_id, 'created_at', v.created_at,
			'markdown_file', CASE WHEN v.markdown IS NULL THEN NULL ELSE 'kb/documents/' || d.id || '/v' || v.version || '.md' END)
			ORDER BY v.version), '[]') FROM kb.versions v WHERE v.document_id = d.id),
		'links', (SELECT coalesce(jsonb_agg(jsonb_build_object('target_id', l.target_id, 'target_title', l.target_title,
			'kind', l.kind, 'label', l.label) ORDER BY l.created_at, l.id), '[]') FROM kb.links l WHERE l.source_id = d.id),
		'share_links', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'last4', s.last4, 'created_at', s.created_at,
			'expires_at', s.expires_at, 'revoked_at', s.revoked_at) ORDER BY s.created_at), '[]') FROM kb.share_links s WHERE s.document_id = d.id),
		'saved_from_chat', (SELECT coalesce(jsonb_agg(jsonb_build_object('chat_id', c.chat_id, 'seq', c.seq, 'saved_at', c.saved_at)
			ORDER BY c.saved_at), '[]') FROM kb.chat_sources c WHERE c.document_id = d.id)
	) ORDER BY d.created_at, d.id), '[]') FROM kb.documents d WHERE d.tenant_id = $1 AND d.owner_id = $2`},
	{"kb/collections.json", `SELECT coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'parent_id', c.parent_id, 'name', c.name,
		'sort_order', c.sort_order, 'hidden_from_ai', c.hidden_from_ai, 'purpose', c.purpose, 'created_at', c.created_at,
		'updated_at', c.updated_at) ORDER BY c.created_at, c.id), '[]') FROM kb.collections c WHERE c.tenant_id = $1 AND c.owner_id = $2`},
	{"kb/pins.json", `SELECT coalesce(jsonb_agg(jsonb_build_object('document_id', p.document_id, 'sort_order', p.sort_order,
		'created_at', p.created_at) ORDER BY p.sort_order, p.created_at), '[]') FROM kb.pins p
		JOIN public.users u ON u.id = p.user_id WHERE u.tenant_id = $1 AND p.user_id = $2`},
	{"kb/reading_progress.json", `SELECT coalesce(jsonb_agg(jsonb_build_object('document_id', r.document_id, 'progress', r.progress,
		'anchor', r.anchor, 'updated_at', r.updated_at) ORDER BY r.updated_at), '[]') FROM kb.reading_progress r
		JOIN public.users u ON u.id = r.user_id WHERE u.tenant_id = $1 AND r.user_id = $2`},
	{"kb/topic_art.json", `SELECT coalesce(jsonb_agg(jsonb_build_object('branch', a.branch, 'crystal', a.crystal,
		'updated_at', a.updated_at) ORDER BY a.branch), '[]') FROM kb.topic_art a
		JOIN public.users u ON u.id = a.owner_id WHERE u.tenant_id = $1 AND a.owner_id = $2`},
	{"kb/ai_rules.json", `SELECT coalesce(jsonb_agg(jsonb_build_object('name', r.name, 'body', r.body, 'version', r.version,
		'deleted', r.deleted, 'updated_by', r.updated_by, 'updated_at', r.updated_at) ORDER BY r.name), '[]') FROM kb.ai_rules r
		JOIN public.users u ON u.id = r.owner_id WHERE u.tenant_id = $1 AND r.owner_id = $2`},
	{"kb/ai_reads.json", `SELECT coalesce(jsonb_agg(jsonb_build_object('document_id', a.document_id, 'day', a.day, 'caller', a.caller,
		'found', a.found, 'opened', a.opened) ORDER BY a.day, a.document_id, a.caller), '[]') FROM kb.ai_reads a
		JOIN public.users u ON u.id = a.user_id WHERE u.tenant_id = $1 AND a.user_id = $2`},
	{"kb/ai_searches.json", `SELECT coalesce(jsonb_agg(jsonb_build_object('day', a.day, 'caller', a.caller,
		'searches', a.searches, 'empty', a.empty) ORDER BY a.day, a.caller), '[]') FROM kb.ai_searches a
		JOIN public.users u ON u.id = a.user_id WHERE u.tenant_id = $1 AND a.user_id = $2`},
	{"kb/chat_ai_settings.json", `SELECT coalesce(jsonb_agg(jsonb_build_object('chat_id', a.chat_id, 'hidden_from_ai', a.hidden_from_ai,
		'updated_at', a.updated_at) ORDER BY a.chat_id), '[]') FROM kb.chat_ai_snapshots a WHERE a.tenant_id = $1 AND a.user_id = $2`},
}

// exportFile is a stored file of the account in the export.
type exportFile struct {
	FileInfo
	key string
	// Path is where the file is in the ZIP; empty with Included false when
	// the size cap or a storage without the object left it out.
	Path     string `json:"path,omitempty"`
	Included bool   `json:"included"`
}

// ExportAccount writes everything the account userID keeps in the knowledge
// base into sink, all of one moment: its documents with their metadata, tags,
// links and share links (never a token), every version's Markdown under
// kb/documents/<id>/v<n>.md, its collections, pins, reading positions, the
// crystals of its topic branches (kb/topic_art.json), its AI rules (kb/ai_rules.json),
// how often AI found and read its documents (kb/ai_reads.json, kb/ai_searches.json),
// its AI kit plugins (kb/ai_kit/index.json, each version's bundle under kb/ai_kit/<plugin>/ while the size cap allows),
// chat AI settings and its original files under kb/files/ while the size
// cap allows (kb/files.json lists every file). The trash is included. It
// reads while the switch serves the owner (chat-read or chat, the hold
// included); otherwise it fails with ErrClosed and the export goes without
// it.
func (s *Service) ExportAccount(ctx context.Context, userID int64, sink ExportSink) error {
	return s.read(ctx, Viewer{UserID: userID}, func(tx pgx.Tx, sc scope) error {
		for _, p := range exportParts {
			var body json.RawMessage
			if err := tx.QueryRow(ctx, p.sql, sc.tenantID, sc.viewer).Scan(&body); err != nil {
				return fmt.Errorf("kb: export %s: %w", p.name, err)
			}
			w, err := sink.Text(p.name)
			if err != nil {
				return err
			}
			if _, err := w.Write(append(body, '\n')); err != nil {
				return fmt.Errorf("kb: export %s: %w", p.name, err)
			}
		}
		if err := exportAIKit(ctx, tx, sc, sink); err != nil {
			return err
		}
		if err := exportMarkdown(ctx, tx, sc, sink); err != nil {
			return err
		}
		return s.exportFiles(ctx, tx, sc, sink)
	})
}

// exportMarkdown writes the Markdown of every version, one row at a time.
func exportMarkdown(ctx context.Context, tx pgx.Tx, sc scope, sink ExportSink) error {
	rows, err := tx.Query(ctx, `SELECT d.id::text, v.version, v.markdown FROM kb.versions v JOIN kb.documents d ON d.id = v.document_id
		WHERE d.tenant_id = $1 AND d.owner_id = $2 AND v.markdown IS NOT NULL ORDER BY d.id, v.version`, sc.tenantID, sc.viewer)
	if err != nil {
		return fmt.Errorf("kb: export versions: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, markdown string
		var version int
		if err := rows.Scan(&id, &version, &markdown); err != nil {
			return fmt.Errorf("kb: export versions: %w", err)
		}
		w, err := sink.Text("kb/documents/" + id + "/v" + strconv.Itoa(version) + ".md")
		if err != nil {
			return err
		}
		if _, err := io.WriteString(w, markdown); err != nil {
			return fmt.Errorf("kb: export versions: %w", err)
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("kb: export versions: %w", err)
	}
	return nil
}

// exportFiles copies the account's ready files and lists them all.
func (s *Service) exportFiles(ctx context.Context, tx pgx.Tx, sc scope, sink ExportSink) error {
	rows, err := tx.Query(ctx, `SELECT `+fileColumns+`, f.object_key FROM kb.files f
		WHERE f.tenant_id = $1 AND f.owner_id = $2 AND f.state = 'ready' ORDER BY f.created_at, f.id`, sc.tenantID, sc.viewer)
	if err != nil {
		return fmt.Errorf("kb: export files: %w", err)
	}
	files, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (exportFile, error) {
		var f exportFile
		var err error
		f.FileInfo, err = scanFile(r, &f.key)
		return f, err
	})
	if err != nil {
		return fmt.Errorf("kb: export files: %w", err)
	}
	for i := range files {
		f := &files[i]
		if s.files == nil {
			continue
		}
		name := cleanFileName(f.Name)
		if name == "" {
			name = "file"
		}
		path := "kb/files/" + f.ID + "-" + name
		w, ok, err := sink.File(path, f.Size)
		if err != nil {
			return err
		}
		if !ok {
			continue
		}
		r, err := s.files.objects.Get(ctx, f.key, 0, -1)
		if err != nil {
			return fmt.Errorf("kb: export file %s: %w", f.ID, err)
		}
		_, err = io.Copy(w, r)
		_ = r.Close()
		if err != nil {
			return fmt.Errorf("kb: export file %s: %w", f.ID, err)
		}
		f.Path, f.Included = path, true
	}
	w, err := sink.Text("kb/files.json")
	if err != nil {
		return err
	}
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	if err := enc.Encode(files); err != nil {
		return fmt.Errorf("kb: export files: %w", err)
	}
	return nil
}

// exportKitVersion is a version of an AI kit plugin in the export.
type exportKitVersion struct {
	AIKitVersion
	// BundleFile is the tar.gz of its files in the ZIP; empty with Included
	// false when the size cap left it out.
	BundleFile string `json:"bundle_file,omitempty"`
	Included   bool   `json:"included"`
}

// exportKitPlugin is an AI kit plugin in the export.
type exportKitPlugin struct {
	AIKitPlugin
	Versions []exportKitVersion `json:"versions"`
}

// exportAIKit writes the bundle of every version and proposal of the
// account's AI kit plugins, as stored (a tar.gz), under
// kb/ai_kit/<plugin>/<version>.tar.gz (a proposal, which has no version
// yet, as proposal-<id>.tar.gz), and lists them all in kb/ai_kit/index.json.
func exportAIKit(ctx context.Context, tx pgx.Tx, sc scope, sink ExportSink) error {
	plugins, err := listAIKit(ctx, tx, sc.viewer)
	if err != nil {
		return err
	}
	index := make([]exportKitPlugin, len(plugins))
	at := make(map[string]int, len(plugins))
	for i, p := range plugins {
		index[i] = exportKitPlugin{AIKitPlugin: p, Versions: []exportKitVersion{}}
		at[p.Name] = i
	}
	rows, err := tx.Query(ctx, `SELECT `+aiKitVersionColumns+`, v.bundle FROM kb.ai_kit_versions v WHERE v.owner_id = $1 ORDER BY v.name, v.id`, sc.viewer)
	if err != nil {
		return fmt.Errorf("kb: export ai kit: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var bundle []byte
		ver, err := scanAIKitVersion(rows, &bundle)
		if err != nil {
			return fmt.Errorf("kb: export ai kit: %w", err)
		}
		i, ok := at[ver.Name]
		if !ok {
			continue
		}
		file := ver.Version
		if file == "" {
			file = "proposal-" + strconv.FormatInt(ver.ID, 10)
		}
		e := exportKitVersion{AIKitVersion: ver}
		path := "kb/ai_kit/" + ver.Name + "/" + file + ".tar.gz"
		w, ok, err := sink.File(path, int64(len(bundle)))
		if err != nil {
			return err
		}
		if ok {
			if _, err := w.Write(bundle); err != nil {
				return fmt.Errorf("kb: export ai kit: %w", err)
			}
			e.BundleFile, e.Included = path, true
		}
		index[i].Versions = append(index[i].Versions, e)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("kb: export ai kit: %w", err)
	}
	w, err := sink.Text("kb/ai_kit/index.json")
	if err != nil {
		return err
	}
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	if err := enc.Encode(index); err != nil {
		return fmt.Errorf("kb: export ai kit: %w", err)
	}
	return nil
}
