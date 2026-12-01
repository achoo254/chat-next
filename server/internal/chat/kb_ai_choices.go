package chat

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// AIChoiceKeeper keeps, for the knowledge base, whether a member hid a chat
// from AI: documents saved from the chat follow that choice even after the
// membership is gone (ADR 0035). Both calls run in the chat's transaction
// of the change, and an error fails the change.
type AIChoiceKeeper interface {
	// RecordChatAIChoice is called when userID hides or shows chatID.
	RecordChatAIChoice(ctx context.Context, tx pgx.Tx, userID, chatID int64, hidden bool) error
	// KeepChatAIChoices is called before every membership of chatID is
	// deleted.
	KeepChatAIChoices(ctx context.Context, tx pgx.Tx, chatID int64) error
}

// SetAIChoiceKeeper connects the knowledge base (nil while it is off).
func (s *Service) SetAIChoiceKeeper(k AIChoiceKeeper) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.aiChoices = k
}

func (s *Service) aiChoiceKeeper() AIChoiceKeeper {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.aiChoices
}
