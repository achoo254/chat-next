package rpc

import (
	"context"
	"log/slog"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/botupdates"
	"app.local/server/internal/chat"
	"connectrpc.com/connect"
)

// messagesService implements MessagesService on the chat core; inline
// button presses wait for the bot's answer through botupdates.
type messagesService struct {
	appv1connect.UnimplementedMessagesServiceHandler
	chat   *chat.Service
	bots   *botupdates.Service
	logger *slog.Logger
}

// sentWith marks ctx for the chat core when the caller's session sends through
// the MCP endpoint (store.Session.ViaAI): the new messages record it.
func sentWith(ctx context.Context) context.Context {
	if sess, ok := sessionFrom(ctx); ok && sess.ViaAI {
		return chat.ViaAI(ctx)
	}
	return ctx
}

// SendMessage over /rpc is what the apps' composers call with the text the user
// typed; the same handler run by an MCP tool is not (chat.FromComposer).
func (s *messagesService) SendMessage(ctx context.Context, req *connect.Request[appv1.SendMessageRequest]) (*connect.Response[appv1.SendMessageResponse], error) {
	ctx = sentWith(ctx)
	if !calledInProcess(ctx) {
		ctx = chat.FromComposer(ctx)
	}
	return call(ctx, s.logger, req, func(me int64, m *appv1.SendMessageRequest) (*appv1.SendMessageResponse, error) {
		return s.chat.SendMessage(ctx, me, m)
	})
}

// SendMedia and SendAlbum over /rpc are what the composers call with the files
// the user attached; an MCP tool running the same handler is not (chat.FromComposer).
func (s *messagesService) SendMedia(ctx context.Context, req *connect.Request[appv1.SendMediaRequest]) (*connect.Response[appv1.SendMediaResponse], error) {
	ctx = sentWith(ctx)
	if !calledInProcess(ctx) {
		ctx = chat.FromComposer(ctx)
	}
	return call(ctx, s.logger, req, func(me int64, m *appv1.SendMediaRequest) (*appv1.SendMediaResponse, error) {
		return s.chat.SendMedia(ctx, me, m)
	})
}

func (s *messagesService) SendAlbum(ctx context.Context, req *connect.Request[appv1.SendAlbumRequest]) (*connect.Response[appv1.SendAlbumResponse], error) {
	ctx = sentWith(ctx)
	if !calledInProcess(ctx) {
		ctx = chat.FromComposer(ctx)
	}
	return call(ctx, s.logger, req, func(me int64, m *appv1.SendAlbumRequest) (*appv1.SendAlbumResponse, error) {
		return s.chat.SendAlbum(ctx, me, m)
	})
}

func (s *messagesService) ForwardMessages(ctx context.Context, req *connect.Request[appv1.ForwardMessagesRequest]) (*connect.Response[appv1.ForwardMessagesResponse], error) {
	ctx = sentWith(ctx)
	return call(ctx, s.logger, req, func(me int64, m *appv1.ForwardMessagesRequest) (*appv1.ForwardMessagesResponse, error) {
		return s.chat.ForwardMessages(ctx, me, m)
	})
}

func (s *messagesService) CopyMessage(ctx context.Context, req *connect.Request[appv1.CopyMessageRequest]) (*connect.Response[appv1.CopyMessageResponse], error) {
	ctx = sentWith(ctx)
	return call(ctx, s.logger, req, func(me int64, m *appv1.CopyMessageRequest) (*appv1.CopyMessageResponse, error) {
		return s.chat.CopyMessage(ctx, me, m)
	})
}

func (s *messagesService) EditMessage(ctx context.Context, req *connect.Request[appv1.EditMessageRequest]) (*connect.Response[appv1.EditMessageResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.EditMessageRequest) (*appv1.EditMessageResponse, error) {
		return s.chat.EditMessage(ctx, me, m)
	})
}

func (s *messagesService) DeleteMessages(ctx context.Context, req *connect.Request[appv1.DeleteMessagesRequest]) (*connect.Response[appv1.DeleteMessagesResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.DeleteMessagesRequest) (*appv1.DeleteMessagesResponse, error) {
		ack, err := s.chat.DeleteMessages(ctx, me, m.GetChatId(), m.GetSeqs(), m.GetForEveryone())
		if err != nil {
			return nil, err
		}
		return &appv1.DeleteMessagesResponse{Ack: ack}, nil
	})
}

func (s *messagesService) ReadHistory(ctx context.Context, req *connect.Request[appv1.ReadHistoryRequest]) (*connect.Response[appv1.ReadHistoryResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.ReadHistoryRequest) (*appv1.ReadHistoryResponse, error) {
		ack, err := s.chat.ReadHistory(ctx, me, m.GetChatId(), m.GetMaxSeq(), m.GetTopicId())
		if err != nil {
			return nil, err
		}
		return &appv1.ReadHistoryResponse{Ack: ack}, nil
	})
}

func (s *messagesService) GetUnreadMentions(ctx context.Context, req *connect.Request[appv1.GetUnreadMentionsRequest]) (*connect.Response[appv1.GetUnreadMentionsResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.GetUnreadMentionsRequest) (*appv1.GetUnreadMentionsResponse, error) {
		seqs, err := s.chat.GetUnreadMentions(ctx, me, m.GetChatId(), m.GetTopicId())
		if err != nil {
			return nil, err
		}
		return &appv1.GetUnreadMentionsResponse{Seqs: seqs}, nil
	})
}

func (s *messagesService) ReadMentions(ctx context.Context, req *connect.Request[appv1.ReadMentionsRequest]) (*connect.Response[appv1.ReadMentionsResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.ReadMentionsRequest) (*appv1.ReadMentionsResponse, error) {
		ack, err := s.chat.ReadMentions(ctx, me, m.GetChatId(), m.GetSeqs())
		if err != nil {
			return nil, err
		}
		return &appv1.ReadMentionsResponse{Ack: ack}, nil
	})
}

func (s *messagesService) PinMessage(ctx context.Context, req *connect.Request[appv1.PinMessageRequest]) (*connect.Response[appv1.PinMessageResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.PinMessageRequest) (*appv1.PinMessageResponse, error) {
		ack, err := s.chat.PinMessage(ctx, me, m.GetChatId(), m.GetSeq(), m.GetSilent())
		if err != nil {
			return nil, err
		}
		return &appv1.PinMessageResponse{Ack: ack}, nil
	})
}

func (s *messagesService) UnpinMessage(ctx context.Context, req *connect.Request[appv1.UnpinMessageRequest]) (*connect.Response[appv1.UnpinMessageResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.UnpinMessageRequest) (*appv1.UnpinMessageResponse, error) {
		ack, err := s.chat.UnpinMessage(ctx, me, m.GetChatId(), m.GetSeq())
		if err != nil {
			return nil, err
		}
		return &appv1.UnpinMessageResponse{Ack: ack}, nil
	})
}

func (s *messagesService) SetReaction(ctx context.Context, req *connect.Request[appv1.SetReactionRequest]) (*connect.Response[appv1.SetReactionResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.SetReactionRequest) (*appv1.SetReactionResponse, error) {
		return s.chat.SetReaction(ctx, me, m.GetChatId(), m.GetSeq(), m.GetEmoji())
	})
}

// SendPoll over /rpc is the composer's poll form (chat.FromComposer), like SendMessage.
func (s *messagesService) SendPoll(ctx context.Context, req *connect.Request[appv1.SendPollRequest]) (*connect.Response[appv1.SendPollResponse], error) {
	ctx = sentWith(ctx)
	if !calledInProcess(ctx) {
		ctx = chat.FromComposer(ctx)
	}
	return call(ctx, s.logger, req, func(me int64, m *appv1.SendPollRequest) (*appv1.SendPollResponse, error) {
		return s.chat.SendPoll(ctx, me, m)
	})
}

func (s *messagesService) VotePoll(ctx context.Context, req *connect.Request[appv1.VotePollRequest]) (*connect.Response[appv1.VotePollResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.VotePollRequest) (*appv1.VotePollResponse, error) {
		return s.chat.VotePoll(ctx, me, m)
	})
}

func (s *messagesService) ClosePoll(ctx context.Context, req *connect.Request[appv1.ClosePollRequest]) (*connect.Response[appv1.ClosePollResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.ClosePollRequest) (*appv1.ClosePollResponse, error) {
		return s.chat.ClosePoll(ctx, me, m)
	})
}

func (s *messagesService) GetPollVoters(ctx context.Context, req *connect.Request[appv1.GetPollVotersRequest]) (*connect.Response[appv1.GetPollVotersResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.GetPollVotersRequest) (*appv1.GetPollVotersResponse, error) {
		return s.chat.GetPollVoters(ctx, me, m)
	})
}

func (s *messagesService) GetHistory(ctx context.Context, req *connect.Request[appv1.GetHistoryRequest]) (*connect.Response[appv1.GetHistoryResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.GetHistoryRequest) (*appv1.GetHistoryResponse, error) {
		return s.chat.GetHistory(ctx, me, m)
	})
}

// PressInlineButton hands the press to the bot and waits up to
// botupdates.AnswerTimeout for its answer; without one it answers
// timed_out (the press still reached the bot).
func (s *messagesService) PressInlineButton(ctx context.Context, req *connect.Request[appv1.PressInlineButtonRequest]) (*connect.Response[appv1.PressInlineButtonResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.PressInlineButtonRequest) (*appv1.PressInlineButtonResponse, error) {
		press, err := s.chat.PressInlineButton(ctx, me, m)
		if err != nil {
			return nil, err
		}
		a, answered, err := s.bots.AwaitAnswer(ctx, press.CallbackID, botupdates.AnswerTimeout)
		if err != nil {
			return nil, err
		}
		if !answered {
			return &appv1.PressInlineButtonResponse{TimedOut: true}, nil
		}
		return &appv1.PressInlineButtonResponse{Text: a.Text, ShowAlert: a.ShowAlert, Url: a.URL}, nil
	})
}

func (s *messagesService) SendInlineResult(ctx context.Context, req *connect.Request[appv1.SendInlineResultRequest]) (*connect.Response[appv1.SendInlineResultResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.SendInlineResultRequest) (*appv1.SendInlineResultResponse, error) {
		return s.chat.SendInlineResult(ctx, me, m)
	})
}

func (s *messagesService) GetLinkPreview(ctx context.Context, req *connect.Request[appv1.GetLinkPreviewRequest]) (*connect.Response[appv1.GetLinkPreviewResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.GetLinkPreviewRequest) (*appv1.GetLinkPreviewResponse, error) {
		return s.chat.GetLinkPreview(ctx, me, m.GetUrl())
	})
}

func (s *messagesService) GetMessageReaders(ctx context.Context, req *connect.Request[appv1.GetMessageReadersRequest]) (*connect.Response[appv1.GetMessageReadersResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.GetMessageReadersRequest) (*appv1.GetMessageReadersResponse, error) {
		return s.chat.GetMessageReaders(ctx, me, m.GetChatId(), m.GetSeq())
	})
}

func (s *messagesService) GetMessageReactions(ctx context.Context, req *connect.Request[appv1.GetMessageReactionsRequest]) (*connect.Response[appv1.GetMessageReactionsResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.GetMessageReactionsRequest) (*appv1.GetMessageReactionsResponse, error) {
		return s.chat.GetMessageReactions(ctx, me, m)
	})
}

func (s *messagesService) UnpinAllMessages(ctx context.Context, req *connect.Request[appv1.UnpinAllMessagesRequest]) (*connect.Response[appv1.UnpinAllMessagesResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.UnpinAllMessagesRequest) (*appv1.UnpinAllMessagesResponse, error) {
		ack, err := s.chat.UnpinAllMessages(ctx, me, m.GetChatId(), m.GetTopicId())
		if err != nil {
			return nil, err
		}
		return &appv1.UnpinAllMessagesResponse{Ack: ack}, nil
	})
}

func (s *messagesService) GetPinnedMessages(ctx context.Context, req *connect.Request[appv1.GetPinnedMessagesRequest]) (*connect.Response[appv1.GetPinnedMessagesResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.GetPinnedMessagesRequest) (*appv1.GetPinnedMessagesResponse, error) {
		return s.chat.GetPinnedMessages(ctx, me, m)
	})
}

func (s *messagesService) ListStickerPacks(ctx context.Context, req *connect.Request[appv1.ListStickerPacksRequest]) (*connect.Response[appv1.ListStickerPacksResponse], error) {
	return call(ctx, s.logger, req, func(me int64, m *appv1.ListStickerPacksRequest) (*appv1.ListStickerPacksResponse, error) {
		return s.chat.ListStickerPacks(ctx, me, m)
	})
}

// SendSticker over /rpc is the composer's sticker picker (chat.FromComposer), like SendMedia.
func (s *messagesService) SendSticker(ctx context.Context, req *connect.Request[appv1.SendStickerRequest]) (*connect.Response[appv1.SendStickerResponse], error) {
	ctx = sentWith(ctx)
	if !calledInProcess(ctx) {
		ctx = chat.FromComposer(ctx)
	}
	return call(ctx, s.logger, req, func(me int64, m *appv1.SendStickerRequest) (*appv1.SendStickerResponse, error) {
		return s.chat.SendSticker(ctx, me, m)
	})
}
