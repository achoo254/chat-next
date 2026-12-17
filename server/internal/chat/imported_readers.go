package chat

import (
	"context"
	"time"
)

// ImportedReader is a person who read a message in a chat synced with another app, and when.
type ImportedReader struct {
	UserID int64
	At     time.Time
}

// ImportedReaders answers who read my message in a chat synced with another app: Chat's own
// read positions do not move for the people there, so the app is asked (Chat Bridge).
type ImportedReaders interface {
	// ImportedMessageReaders lists who read my message seq of chatID, newest first. ok is
	// false when the message is not mine synced with an app; hidden is true when the app
	// does not tell for that message (a group too big, a message too old).
	ImportedMessageReaders(ctx context.Context, me, chatID, seq int64) (readers []ImportedReader, hidden, ok bool, err error)
}

// SetImportedReaders connects the Chat Bridge (nil while it is off).
func (s *Service) SetImportedReaders(r ImportedReaders) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.importedReaders = r
}

func (s *Service) importedReadersOf() ImportedReaders {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.importedReaders
}
