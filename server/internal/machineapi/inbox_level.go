package machineapi

import (
	"context"
	"errors"
	"strconv"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/chat"
	"app.local/server/internal/push"
	"app.local/server/internal/ratelimit"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
)

// The chat inbox (owner, 29/11/2026): one machine of a user that keeps an
// Advisor key has Jev level the new messages of the user's Telegram and Zalo
// chats, while the user keeps "Xếp hộp thư bằng AI" on, and sends the level
// here. The server holds no AI key and reads no message for it: it checks
// the machine, the switch and the chat, keeps the level and pushes "needs an
// answer" with the chat's name only.

// InboxLeveler keeps the levels of a user's chats (chat.Service).
type InboxLeveler interface {
	SetInboxLevel(ctx context.Context, me, chatID int64, level string, sure float64) (chat.InboxLevelResult, error)
}

// InboxNotifier sends the "needs an answer" push (push.Service).
type InboxNotifier interface {
	NotifyInbox(ctx context.Context, userID int64, n push.InboxNotice) (int, error)
}

var (
	// limitInboxLevels bounds the levels one machine sends (Jev weighs at
	// most a few chats a minute on the machine).
	limitInboxLevels = ratelimit.Rule{Rate: 0.5, Burst: 20}
	// limitInboxPushes bounds the "needs an answer" pushes of one machine.
	limitInboxPushes = ratelimit.Rule{Rate: 1.0 / 60, Burst: 3}
)

var inboxLevels = map[appv1.InboxLevel]string{
	appv1.InboxLevel_INBOX_LEVEL_NOW:   chat.InboxNow,
	appv1.InboxLevel_INBOX_LEVEL_LATER: chat.InboxLater,
	appv1.InboxLevel_INBOX_LEVEL_INFO:  chat.InboxInfo,
}

// inboxTriage reports whether machine levels its owner's chats now (the
// owner keeps the switch on and it is the owner's one machine that does it)
// and since when the switch is on (zero when the machine does not level).
func (s *Service) inboxTriage(ctx context.Context, machine store.AuthenticatedMachine) (bool, time.Time, error) {
	t, err := s.store.InboxTriageMachine(ctx, s.cfg.TenantID, machine.UserID)
	if err != nil || !t.On || t.MachineID != machine.ID {
		return false, time.Time{}, err
	}
	return true, t.Since, nil
}

func (s *Service) SetChatInboxLevel(ctx context.Context, req *connect.Request[appv1.SetChatInboxLevelRequest]) (*connect.Response[appv1.SetChatInboxLevelResponse], error) {
	if s.cfg.Inbox == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("the chat inbox is not served"))
	}
	machine, err := s.liveMachine(ctx, req)
	if err != nil {
		return nil, err
	}
	m := req.Msg
	level, ok := inboxLevels[m.GetLevel()]
	if !ok {
		return nil, invalid("level must be NOW, LATER or INFO")
	}
	// NaN fails both comparisons and is refused too.
	if p := m.GetProbability(); !(p >= 0 && p <= 1) {
		return nil, invalid("probability must be 0 to 1")
	}
	if m.GetChatId() <= 0 {
		return nil, invalid("chat_id is required")
	}
	id := strconv.FormatInt(machine.ID, 10)
	if !s.limiter.Allow(limitInboxLevels, "inboxlevel:"+id) {
		return nil, connect.NewError(connect.CodeResourceExhausted, errors.New("rate_limited: too many levels; retry later"))
	}
	triage, err := s.store.InboxTriageMachine(ctx, s.cfg.TenantID, machine.UserID)
	if err != nil {
		return nil, s.internal(ctx, req.Spec().Procedure, err)
	}
	if !triage.On {
		return nil, connect.NewError(connect.CodeFailedPrecondition,
			errors.New("inbox_triage_off: the owner turned the AI inbox off"))
	}
	if triage.MachineID != machine.ID {
		return nil, connect.NewError(connect.CodePermissionDenied,
			errors.New("not_inbox_machine: another machine of the owner levels the inbox"))
	}
	res, err := s.cfg.Inbox.SetInboxLevel(ctx, machine.UserID, m.GetChatId(), level, m.GetProbability())
	switch {
	case errors.Is(err, chat.ErrInboxHidden):
		return nil, connect.NewError(connect.CodePermissionDenied,
			errors.New("chat_hidden_from_ai: the owner hid this chat from AI; never level it"))
	case errors.Is(err, chat.ErrInboxNotBridged):
		return nil, connect.NewError(connect.CodePermissionDenied,
			errors.New("chat_not_bridged: only chats synced with Telegram or Zalo are levelled"))
	case errors.Is(err, chat.ErrInboxMuted):
		return nil, connect.NewError(connect.CodePermissionDenied,
			errors.New("chat_muted: the owner muted this chat"))
	case connect.CodeOf(err) == connect.CodeNotFound, connect.CodeOf(err) == connect.CodePermissionDenied:
		// A chat the owner is not in (any more).
		return nil, connect.NewError(connect.CodeNotFound, errors.New("chat not found"))
	case connect.CodeOf(err) == connect.CodeInvalidArgument, connect.CodeOf(err) == connect.CodeResourceExhausted:
		return nil, err
	case err != nil:
		return nil, s.internal(ctx, req.Spec().Procedure, err)
	}
	if res.Raised && s.inboxPush != nil {
		if s.limiter.Allow(limitInboxPushes, "inboxpush:"+id) {
			s.sendInbox(ctx, machine.UserID, push.InboxNotice{ChatID: m.GetChatId(), Title: res.Title})
		} else {
			s.logger.Info("inbox push skipped: the machine's budget is spent", "machine_id", machine.ID)
		}
	}
	return connect.NewResponse(&appv1.SetChatInboxLevelResponse{Applied: res.Applied, Level: chat.InboxLevelWire(res.Level)}), nil
}

func (s *Service) sendInbox(ctx context.Context, userID int64, n push.InboxNotice) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), notifyTimeout)
	defer cancel()
	n.At = s.now()
	if _, err := s.inboxPush.NotifyInbox(ctx, userID, n); err != nil {
		s.logger.Warn("inbox push failed", "err", err)
	}
}
