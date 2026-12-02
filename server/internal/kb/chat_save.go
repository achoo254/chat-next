package kb

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// SaveMessage is a chat message to save into the knowledge base («Lưu vào
// KB»): its text as a note, or its file as an office document. Messages
// bridged from Telegram or Zalo are chat messages like any other.
type SaveMessage struct {
	ChatID int64 `json:"chat_id"`
	Seq    int64 `json:"seq"`
	// File saves the message's file; false saves its text.
	File bool `json:"file"`
	// Title of a saved text (default: its first line); a saved file is
	// titled by its name.
	Title        string `json:"title"`
	Lang         string `json:"lang"`
	Scope        Scope  `json:"scope"`
	CollectionID string `json:"collection_id"`
	// KeepDuplicate stores a file although v already has the same bytes.
	KeepDuplicate bool `json:"keep_duplicate"`
}

// SavedMessage is the document a saved message made; File is set for a
// saved file.
type SavedMessage struct {
	Document Document  `json:"document"`
	File     *FileInfo `json:"file,omitempty"`
}

// chatMessage is a message as the saver sees it.
type chatMessage struct {
	text string
}

// visibleMessage reads message (chatID, seq) when v may read it now: v is
// a current member of the chat (not one who left), the message is within
// v's history, not deleted for everyone and not hidden for v, in a live
// chat of the tenant. The membership row stays locked (FOR SHARE) to the
// end of the transaction, so a leave waits for the save. A message v may
// not read is ErrNotFound, whatever the reason.
//
// This is the chat's rule of attachableFile (package chat) without its
// exception for former members: a saved copy outlives the chat, so only a
// current member makes one.
func (s *Service) visibleMessage(ctx context.Context, tx pgx.Tx, v Viewer, chatID, seq int64) (chatMessage, error) {
	if chatID <= 0 || seq <= 0 {
		return chatMessage{}, ErrNotFound
	}
	var m chatMessage
	err := tx.QueryRow(ctx, `
		SELECT m.text FROM public.messages m
		JOIN public.chats c ON c.id = m.chat_id AND c.tenant_id = $3 AND c.deleted_at IS NULL
		JOIN public.chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = $4
			AND cm.left_at IS NULL AND cm.visible_from_seq <= m.seq
		WHERE m.chat_id = $1 AND m.seq = $2 AND m.deleted_at IS NULL
			AND NOT EXISTS (SELECT 1 FROM public.user_hidden_messages h
				WHERE h.user_id = $4 AND h.chat_id = m.chat_id AND h.seq = m.seq)
		FOR SHARE OF cm`, chatID, seq, s.tenantID, v.UserID).Scan(&m.text)
	if errors.Is(err, pgx.ErrNoRows) {
		return chatMessage{}, ErrNotFound
	}
	if err != nil {
		return chatMessage{}, fmt.Errorf("kb: read message: %w", err)
	}
	return m, nil
}

// messageFile is the stored file a message carries as its media.
type messageFile struct {
	key  string
	name string
	size int64
}

// lockMessageFile returns the file of message (chatID, seq), locked
// against the chat's collection of unreferenced files (FOR SHARE, as
// media.LockFile) until the transaction ends. ErrNoFile when the message
// carries none (a file another app kept and the bridge never downloaded).
func (s *Service) lockMessageFile(ctx context.Context, tx pgx.Tx, chatID, seq int64) (messageFile, error) {
	var f messageFile
	err := tx.QueryRow(ctx, `
		SELECT f.object_key, f.file_name, f.size FROM public.message_files mf
		JOIN public.files f ON f.id = mf.file_id AND f.tenant_id = $3
		WHERE mf.chat_id = $1 AND mf.seq = $2 AND mf.role = 'media'
		FOR SHARE OF f`, chatID, seq, s.tenantID).Scan(&f.key, &f.name, &f.size)
	if errors.Is(err, pgx.ErrNoRows) {
		return messageFile{}, ErrNoFile
	}
	if err != nil {
		return messageFile{}, fmt.Errorf("kb: read message file: %w", err)
	}
	return f, nil
}

// SaveFromMessage copies a chat message into a new private document of v,
// on the server, checking that v may read the message at that moment. The
// document keeps a link to the message (kb.chat_sources) and is a copy of
// its own: it stays when the message is deleted or v leaves the chat. The
// chat has no limit on copying or forwarding a message that would apply.
//
// A saved file must be one of the kinds UploadFile takes, and is checked
// the same way (ErrNoFile when the message carries no stored file); it is
// read under the lock of the chat's file row, so the chat cannot collect
// it meanwhile. The message's caption becomes the text of the saved
// document's version 1: the note that goes with the file.
func (s *Service) SaveFromMessage(ctx context.Context, v Viewer, in SaveMessage, opID string) (SavedMessage, error) {
	return s.saveFromMessage(ctx, v, in, opID, false)
}

// saveFromMessage is SaveFromMessage; for ai, the saved document must be
// one AI may touch (not in a collection hidden from AI, nor from a chat the
// saver hid from AI), or nothing is saved.
func (s *Service) saveFromMessage(ctx context.Context, v Viewer, in SaveMessage, opID string, ai bool) (SavedMessage, error) {
	if v.guest() {
		return SavedMessage{}, ErrForbidden
	}
	doc := fileDocument{Lang: in.Lang, Scope: in.Scope, CollectionID: in.CollectionID}
	if err := doc.check(); err != nil {
		return SavedMessage{}, err
	}
	in.Lang, in.Scope = doc.Lang, doc.Scope
	if in.File {
		return s.saveMessageFile(ctx, v, in, doc, opID, ai)
	}
	via := viaEditor
	if ai {
		via = viaAI
	}
	return writeOnce(ctx, s, v, opID, "save_message", in, func(tx pgx.Tx) (SavedMessage, error) {
		m, err := s.visibleMessage(ctx, tx, v, in.ChatID, in.Seq)
		if err != nil {
			return SavedMessage{}, err
		}
		if strings.TrimSpace(m.text) == "" {
			return SavedMessage{}, invalid("the message has no text")
		}
		if err := checkMarkdown(m.text); err != nil {
			return SavedMessage{}, err
		}
		title := in.Title
		if title == "" {
			title = firstLine(m.text)
		}
		if title, err = checkTitle(title); err != nil {
			return SavedMessage{}, err
		}
		d, err := s.insertDocument(ctx, tx, v, NewDocument{
			Title: title, Markdown: m.text, Kind: "note", Lang: in.Lang, Scope: in.Scope, CollectionID: in.CollectionID,
		}, via)
		if err != nil {
			return SavedMessage{}, err
		}
		if err := s.addChatSource(ctx, tx, v, d.ID, in.ChatID, in.Seq); err != nil {
			return SavedMessage{}, err
		}
		if ai {
			if err := s.aiTouchable(ctx, tx, d.ID); err != nil {
				return SavedMessage{}, err
			}
		}
		return SavedMessage{Document: d}, nil
	})
}

// saveMessageFile is SaveFromMessage of the message's file.
func (s *Service) saveMessageFile(ctx context.Context, v Viewer, in SaveMessage, doc fileDocument, opID string, ai bool) (SavedMessage, error) {
	fs, err := s.fileStore()
	if err != nil {
		return SavedMessage{}, err
	}
	var (
		sp     *spooled
		name   string
		kind   FileKind
		replay SavedMessage
		done   bool
	)
	// The bytes are read into a file of their own while the chat's file
	// row is locked; once they are, the chat may collect its copy.
	err = s.write(ctx, OpContent, func(tx pgx.Tx) error {
		if err := s.writer(ctx, tx, v); err != nil {
			return err
		}
		var err error
		if replay, done, err = replayed[any, SavedMessage](ctx, tx, v.UserID, opID, "save_message", in); err != nil || done {
			return err
		}
		if _, err := s.visibleMessage(ctx, tx, v, in.ChatID, in.Seq); err != nil {
			return err
		}
		mf, err := s.lockMessageFile(ctx, tx, in.ChatID, in.Seq)
		if err != nil {
			return err
		}
		name = cleanFileName(mf.name)
		if kind = kindOfName(name); kind == "" {
			return fmt.Errorf("%w: only .docx, .xlsx, .pptx, .pdf and .md files", ErrUnsupportedType)
		}
		if mf.size > MaxFileBytes {
			return ErrTooLarge
		}
		body, err := fs.objects.Get(ctx, mf.key, 0, -1)
		if err != nil {
			return fmt.Errorf("kb: read the message's file: %w", err)
		}
		defer func() { _ = body.Close() }()
		sp, err = fs.spool(body)
		return err
	})
	if err != nil || done {
		if sp != nil {
			sp.remove()
		}
		return replay, err
	}
	defer sp.remove()
	if err := checkContent(sp.file, sp.size, kind); err != nil {
		return SavedMessage{}, err
	}
	return storeFile(ctx, s, newFile{op: OpContent, owner: v.UserID, name: name, mime: mimeOf[kind], sp: sp}, storeSpec[SavedMessage]{
		check: func(tx pgx.Tx) (SavedMessage, bool, error) {
			return checkNewFile[SavedMessage](ctx, s, tx, v, opID, "save_message", in, sp.sha256, in.KeepDuplicate)
		},
		opID: opID, opKind: "save_message", opReq: in,
		finish: func(tx pgx.Tx, _ *recorder, f FileInfo) (SavedMessage, error) {
			// Checked again where the copy commits: v may have left. The
			// caption is read here too, so an edit made meanwhile is the
			// one kept.
			m, err := s.visibleMessage(ctx, tx, v, in.ChatID, in.Seq)
			if err != nil {
				return SavedMessage{}, err
			}
			note := strings.TrimSpace(m.text)
			if err := checkMarkdown(note); err != nil {
				return SavedMessage{}, err
			}
			stored, err := s.fileDocument(ctx, tx, v, f, doc, note)
			if err != nil {
				return SavedMessage{}, err
			}
			if err := s.addChatSource(ctx, tx, v, stored.Document.ID, in.ChatID, in.Seq); err != nil {
				return SavedMessage{}, err
			}
			if ai {
				if err := s.aiTouchable(ctx, tx, stored.Document.ID); err != nil {
					return SavedMessage{}, err
				}
			}
			return SavedMessage{Document: stored.Document, File: &stored.File}, nil
		},
	})
}

// addChatSource links document docID to the message it was saved from. No
// foreign key: the link stays when the message or the chat goes.
func (s *Service) addChatSource(ctx context.Context, tx pgx.Tx, v Viewer, docID string, chatID, seq int64) error {
	if _, err := tx.Exec(ctx, `INSERT INTO kb.chat_sources (id, document_id, user_id, chat_id, seq, saved_at) VALUES ($1, $2, $3, $4, $5, $6)`,
		newUUID(), docID, v.UserID, chatID, seq, s.now()); err != nil {
		return fmt.Errorf("kb: record source: %w", err)
	}
	return nil
}

// firstLine is the first non-empty line of text, cut to MaxTitleChars.
func firstLine(text string) string {
	for line := range strings.SplitSeq(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if utf8.RuneCountInString(line) > MaxTitleChars {
			line = string([]rune(line)[:MaxTitleChars])
		}
		return line
	}
	return ""
}
