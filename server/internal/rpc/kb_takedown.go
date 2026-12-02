package rpc

import (
	"context"
	"errors"

	appv1 "app.local/server/gen/app/v1"
	"connectrpc.com/connect"
)

// TakeDownKbShare is for operators only; the knowledge base never reads who
// they are, so the check is here.
func (s *moderationService) TakeDownKbShare(ctx context.Context, req *connect.Request[appv1.TakeDownKbShareRequest]) (*connect.Response[appv1.TakeDownKbShareResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.TakeDownKbShareRequest) (*appv1.TakeDownKbShareResponse, error) {
		if !s.chat.IsOperator(me) {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("moderation is for operators only"))
		}
		if s.kb == nil {
			return nil, errKBDisabled
		}
		td, err := s.kb.TakeDown(ctx, me, m.GetAddress(), m.GetReason())
		if err != nil {
			return nil, kbError(err)
		}
		notified := false
		if s.takedownNotifier != nil {
			// After the commit: the takedown stands even when the notice fails.
			if err := s.takedownNotifier.NotifyKbTakedown(context.WithoutCancel(ctx), td.OwnerID, td.Title, m.GetReason()); err != nil {
				s.logger.Warn("takedown notice failed", "document_id", td.DocumentID, "err", err)
			} else {
				notified = true
			}
		}
		return &appv1.TakeDownKbShareResponse{DocumentId: td.DocumentID, Title: td.Title, WasPublic: td.WasPublic,
			LinksRevoked: int32(td.LinksRevoked), OwnerNotified: notified}, nil
	})
}
