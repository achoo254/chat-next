package chat

import (
	"context"

	appv1 "app.local/server/gen/app/v1"
)

// AnnounceChatAnalysis tells every session of userID that a reply analysis
// of chatID was stored (replyassist.Service), so open views read it again.
// A hint without content, through the user's log like
// AnnounceAgentProjectsChanged.
func (s *Service) AnnounceChatAnalysis(ctx context.Context, userID, chatID int64) error {
	_, err := s.inTx(ctx, func(t *txn) error {
		t.toUsers(t.event(kindChatAnalysis, chatID, userID), []int64{userID}, &appv1.Update{
			Kind: &appv1.Update_ChatAnalysis{ChatAnalysis: &appv1.UpdateChatAnalysis{ChatId: chatID}},
		})
		return nil
	})
	return err
}

// AnnounceContactProfile tells every session of userID that the profile of
// profileUserID, or its open items, changed or went away.
func (s *Service) AnnounceContactProfile(ctx context.Context, userID, profileUserID int64) error {
	_, err := s.inTx(ctx, func(t *txn) error {
		t.toUsers(t.event(kindContactProfile, 0, userID), []int64{userID}, &appv1.Update{
			Kind: &appv1.Update_ContactProfile{ContactProfile: &appv1.UpdateContactProfile{UserId: profileUserID}},
		})
		return nil
	})
	return err
}
