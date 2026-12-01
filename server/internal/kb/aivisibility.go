package kb

import (
	"context"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
)

// Hidden from AI (ADR 0035). A document is hidden from AI when it is hidden
// itself, when its collection or one above it is, or when its owner hid a
// chat it was saved from; kb.ai_hidden is that rule, and missing data counts
// as hidden. Its title, text, excerpts, tags, links and counts then never
// reach AI or Jev, by any path: everything that sends knowledge base
// content out of the server for AI reads it through ForAI or SearchForAI,
// right before it sends (aivisibility_guard_test.go keeps it so). Hiding
// does not call back what was sent before.

// AIPath names one way knowledge base content leaves the server for AI or
// Jev. Each has a test that a hidden document never takes it.
type AIPath string

// The paths to AI.
const (
	// AIPathMCP: the user's own AI through the chat's MCP endpoint.
	AIPathMCP AIPath = "mcp"
	// AIPathSemanticSearch: search by meaning, which the user's tunelo
	// machine runs with the user's own key.
	AIPathSemanticSearch AIPath = "semantic-search"
	// AIPathAdvisor: the chat's advisor (Cố vấn) and its Jev questions.
	AIPathAdvisor AIPath = "advisor"
	// AIPathReplyAssistant: the reply assistant of the chat.
	AIPathReplyAssistant AIPath = "reply-assistant"
	// AIPathClassify: file classification and tag suggestions, run only
	// when the user asks.
	AIPathClassify AIPath = "classify"
)

// AIPaths is every path to AI.
var AIPaths = []AIPath{AIPathMCP, AIPathSemanticSearch, AIPathAdvisor, AIPathReplyAssistant, AIPathClassify}

// MaxAIDocuments bounds one read for AI.
const MaxAIDocuments = 100

// AIDocument is what AI may read of a document: its latest version.
type AIDocument struct {
	ID      string   `json:"id"`
	Title   string   `json:"title"`
	Version int      `json:"version"`
	Tags    []string `json:"tags"`
	// Text is the Markdown, then the visible text of its file.
	Text string `json:"text"`
}

func (p AIPath) valid() bool { return slices.Contains(AIPaths, p) }

// ForAI returns, of the documents ids, those v's AI may read now: ones v
// may read that are not hidden from AI, in the order asked. Any other id
// is left out without saying why, so nothing tells a hidden document from a
// missing one. Call it right before each send and never keep its result for
// a later one: a document hidden in between must not go.
func (s *Service) ForAI(ctx context.Context, v Viewer, path AIPath, ids []string) ([]AIDocument, error) {
	if !path.valid() {
		return nil, invalid("unknown AI path %q", path)
	}
	if v.guest() {
		return nil, ErrForbidden
	}
	if len(ids) > MaxAIDocuments {
		return nil, invalid("at most %d documents for AI at once", MaxAIDocuments)
	}
	clean := make([]string, 0, len(ids))
	for _, id := range ids {
		if c, ok := canonicalUUID(id); ok && !slices.Contains(clean, c) {
			clean = append(clean, c)
		}
	}
	out := []AIDocument{}
	if len(clean) == 0 {
		return out, nil
	}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		if !sc.others {
			return fmt.Errorf("%w: AI is off", ErrClosed)
		}
		rows, err := tx.Query(ctx, `
			SELECT d.id::text, d.title, coalesce(lv.version, 0),
				ARRAY(SELECT t.tag FROM kb.tags t WHERE t.document_id = d.id ORDER BY t.tag),
				concat_ws(E'\n\n', nullif(lv.markdown, ''), nullif(e.text, ''))
			FROM kb.documents d
			LEFT JOIN LATERAL (SELECT version, markdown, file_id FROM kb.versions WHERE document_id = d.id ORDER BY version DESC LIMIT 1) lv ON true
			LEFT JOIN kb.extractions e ON e.file_id = lv.file_id AND e.state = 'done'
			WHERE d.id = ANY($4::uuid[]) AND `+readable("d")+` AND NOT kb.ai_hidden(d.id)`, sc.args(clean)...)
		if err != nil {
			return fmt.Errorf("kb: read for AI: %w", err)
		}
		found, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (AIDocument, error) {
			var d AIDocument
			err := r.Scan(&d.ID, &d.Title, &d.Version, &d.Tags, &d.Text)
			if d.Tags == nil {
				d.Tags = []string{}
			}
			return d, err
		})
		if err != nil {
			return fmt.Errorf("kb: read for AI: %w", err)
		}
		for _, id := range clean {
			if i := slices.IndexFunc(found, func(d AIDocument) bool { return d.ID == id }); i >= 0 {
				out = append(out, found[i])
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// SendToAI reads the documents ids for AI (ForAI) and hands what may go
// straight to send, with nothing in between: the check is as close to the
// send as the server can make it. send is not called when nothing may go.
func (s *Service) SendToAI(ctx context.Context, v Viewer, path AIPath, ids []string, send func([]AIDocument) error) error {
	docs, err := s.ForAI(ctx, v, path, ids)
	if err != nil {
		return err
	}
	if len(docs) == 0 {
		return nil
	}
	return send(docs)
}

// SearchForAI is Search for v's AI: documents hidden from AI are not in the
// query's reach at all, so neither they nor their excerpts, counts or
// suggestions come back. Like ForAI, it is read right before the send.
func (s *Service) SearchForAI(ctx context.Context, v Viewer, path AIPath, req SearchRequest) (SearchPage, error) {
	if !path.valid() {
		return SearchPage{}, invalid("unknown AI path %q", path)
	}
	return s.search(ctx, v, req, true)
}

// SetDocumentHiddenFromAI hides v's document from AI or shows it again.
// Hiding is logged (EventHideDocument), so a restored copy hides it again.
func (s *Service) SetDocumentHiddenFromAI(ctx context.Context, v Viewer, id string, hidden bool, opID string) (Document, error) {
	req := struct {
		ID     string `json:"id"`
		Hidden bool   `json:"hidden"`
	}{id, hidden}
	return writeOnceLogged(ctx, s, v, opID, "set_document_hidden_from_ai", req, func(tx pgx.Tx, rec *recorder) (Document, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return Document{}, err
		}
		if d.HiddenFromAI == hidden {
			return d, nil
		}
		if hidden {
			rec.record(Event{Kind: EventHideDocument, Doc: d.ID, At: s.now().Unix()})
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.documents SET hidden_from_ai = $2, updated_at = $3 WHERE id = $1`, d.ID, hidden, s.now()); err != nil {
			return Document{}, fmt.Errorf("kb: set hidden from AI: %w", err)
		}
		return s.reload(ctx, tx, d.ID)
	})
}

// SetCollectionHiddenFromAI hides v's collection, and everything in it at
// any depth, from AI or shows it again. Hiding is logged
// (EventHideCollection).
func (s *Service) SetCollectionHiddenFromAI(ctx context.Context, v Viewer, id string, hidden bool, opID string) (Collection, error) {
	req := struct {
		ID     string `json:"id"`
		Hidden bool   `json:"hidden"`
	}{id, hidden}
	return writeOnceLogged(ctx, s, v, opID, "set_collection_hidden_from_ai", req, func(tx pgx.Tx, rec *recorder) (Collection, error) {
		cid, err := s.ownCollection(ctx, tx, v, id)
		if err != nil {
			return Collection{}, err
		}
		c, err := scanCollection(tx.QueryRow(ctx, `SELECT `+collectionColumns+` FROM kb.collections WHERE id = $1 FOR UPDATE`, cid))
		if err != nil {
			return Collection{}, fmt.Errorf("kb: read collection: %w", err)
		}
		if c.HiddenFromAI == hidden {
			return c, nil
		}
		if hidden {
			rec.record(Event{Kind: EventHideCollection, Coll: cid, At: s.now().Unix()})
		}
		c, err = scanCollection(tx.QueryRow(ctx, `UPDATE kb.collections SET hidden_from_ai = $2, updated_at = $3 WHERE id = $1
			RETURNING `+collectionColumns, cid, hidden, s.now()))
		if err != nil {
			return Collection{}, fmt.Errorf("kb: set hidden from AI: %w", err)
		}
		return c, nil
	})
}

// RecordChatAIChoice keeps the knowledge base's copy of whether userID hid
// chatID from AI, in the chat's own transaction tx of that change. Hiding a
// chat that documents were saved from is logged (EventHideChat) before the
// change may commit: when the log cannot be written, the change fails.
func (s *Service) RecordChatAIChoice(ctx context.Context, tx pgx.Tx, userID, chatID int64, hidden bool) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock_shared(`+switchLock+`)`); err != nil {
		return fmt.Errorf("kb: switch lock: %w", err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO kb.chat_ai_snapshots (tenant_id, user_id, chat_id, hidden_from_ai, updated_at) VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (user_id, chat_id) DO UPDATE SET hidden_from_ai = EXCLUDED.hidden_from_ai, updated_at = EXCLUDED.updated_at`,
		s.tenantID, userID, chatID, hidden, s.now()); err != nil {
		return fmt.Errorf("kb: keep chat AI choice: %w", err)
	}
	if !hidden {
		return nil
	}
	return s.logChatHides(ctx, tx, chatID, []int64{userID})
}

// KeepChatAIChoices copies, in the chat's transaction tx, whether each
// member of chatID hid it from AI, before every membership of the chat is
// deleted: documents saved from the chat keep their owner's last choice.
// The hides among them are logged (EventHideChat).
func (s *Service) KeepChatAIChoices(ctx context.Context, tx pgx.Tx, chatID int64) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock_shared(`+switchLock+`)`); err != nil {
		return fmt.Errorf("kb: switch lock: %w", err)
	}
	rows, err := tx.Query(ctx, `
		INSERT INTO kb.chat_ai_snapshots (tenant_id, user_id, chat_id, hidden_from_ai, updated_at)
		SELECT $1, cm.user_id, cm.chat_id, cm.hidden_from_ai OR coalesce(a.hidden_from_ai, false), $3
		FROM public.chat_members cm
		LEFT JOIN kb.chat_ai_snapshots a ON a.user_id = cm.user_id AND a.chat_id = cm.chat_id
		WHERE cm.chat_id = $2 AND EXISTS (SELECT 1 FROM kb.chat_sources s WHERE s.user_id = cm.user_id AND s.chat_id = cm.chat_id)
		ON CONFLICT (user_id, chat_id) DO UPDATE SET hidden_from_ai = EXCLUDED.hidden_from_ai, updated_at = EXCLUDED.updated_at
		RETURNING user_id, hidden_from_ai`, s.tenantID, chatID, s.now())
	if err != nil {
		return fmt.Errorf("kb: keep chat AI choices: %w", err)
	}
	var hiders []int64
	for rows.Next() {
		var user int64
		var hidden bool
		if err := rows.Scan(&user, &hidden); err != nil {
			rows.Close()
			return fmt.Errorf("kb: keep chat AI choices: %w", err)
		}
		if hidden {
			hiders = append(hiders, user)
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("kb: keep chat AI choices: %w", err)
	}
	return s.logChatHides(ctx, tx, chatID, hiders)
}

// logChatHides logs EventHideChat for each of users who saved documents
// from chatID.
func (s *Service) logChatHides(ctx context.Context, tx pgx.Tx, chatID int64, users []int64) error {
	var evs []Event
	for _, u := range users {
		var saved bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.chat_sources WHERE user_id = $1 AND chat_id = $2)`, u, chatID).Scan(&saved); err != nil {
			return fmt.Errorf("kb: chat sources: %w", err)
		}
		if saved {
			evs = append(evs, Event{Kind: EventHideChat, User: u, Chat: chatID, At: s.now().Unix()})
		}
	}
	if len(evs) == 0 {
		return nil
	}
	// The commit frame follows with the next logged change, or at the next
	// start: the marks moved in tx say whether it committed.
	_, err := s.appendEvents(ctx, tx, evs)
	return err
}
