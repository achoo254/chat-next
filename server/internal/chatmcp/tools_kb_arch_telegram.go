package chatmcp

import (
	"context"
	"errors"
	"fmt"
	"time"

	"connectrpc.com/connect"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"app.local/server/internal/bridge"
	bridgeengine "app.local/server/internal/bridge/engine"
	"app.local/server/internal/kb"
	"app.local/server/internal/ratelimit"
)

// The Telegram tools of the Architecture menu's source scout (ADR 0042), for
// the owner's chosen architecture reader only (kb_arch_not_reader for any
// other machine): kb_arch_telegram_search, kb_arch_telegram_similar and
// kb_arch_telegram_sample look for public channels and read a sample of one
// on the owner's own Telegram account, without joining anything and never
// sending. They share one budget per owner (archTelegramRule) so a scout
// cannot get the personal account flagged. Joining is the server's, on an
// approval (kb_arch_decide); no tool joins.

// ArchTelegram reads public Telegram channels on an owner's account
// (*bridgeengine.Engine).
type ArchTelegram interface {
	SearchPublicChannels(ctx context.Context, owner int64, query string) ([]bridge.PublicChannel, error)
	SimilarChannels(ctx context.Context, owner int64, username string) ([]bridge.PublicChannel, error)
	SampleChannel(ctx context.Context, owner int64, username string, limit int) ([]bridge.ChannelPost, error)
}

// archTelegramRule is the budget of the three tools together, per owner: 30
// calls an hour.
var archTelegramRule = ratelimit.Rule{Rate: 30.0 / 3600, Burst: 30}

type archTelegramSearchInput struct {
	MachineID int64  `json:"machine_id" jsonschema:"this machine's id in Chat (tunelo's machineId)"`
	Query     string `json:"query" jsonschema:"words of the channel's name or description, at most 64 characters"`
}

type archTelegramSimilarInput struct {
	MachineID int64  `json:"machine_id" jsonschema:"this machine's id in Chat (tunelo's machineId)"`
	Username  string `json:"username" jsonschema:"the public channel's name, without @"`
}

type archTelegramSampleInput struct {
	MachineID int64  `json:"machine_id" jsonschema:"this machine's id in Chat (tunelo's machineId)"`
	Username  string `json:"username" jsonschema:"the public channel's or group's name, without @"`
	Limit     int    `json:"limit,omitempty" jsonschema:"how many of the newest posts, 1 to 30 (default 20)"`
}

type archTelegramChannel struct {
	Username     string `json:"username"`
	Title        string `json:"title"`
	Participants int    `json:"participants"`
}

type archTelegramPost struct {
	// Date is RFC 3339, UTC.
	Date string `json:"date"`
	Text string `json:"text"`
}

const archSampleDefault = 20

// archTelegramRun runs one of the three tools: the caller must be the chosen
// reader and within the owner's budget; the bridge's errors become tool
// errors.
func archTelegramRun[In any](t *toolset, machineOf func(In) int64, run func(ctx context.Context, tg ArchTelegram, owner int64, in In) (any, error)) func(context.Context, In) (any, error) {
	return kbRun(t, false, func(ctx context.Context, v kb.Viewer, in In) (any, error) {
		if err := t.h.cfg.KB.CheckArchReader(ctx, v, machineOf(in)); err != nil {
			return nil, err
		}
		tg := t.h.cfg.ArchTelegram
		if tg == nil {
			return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("no_telegram: the Chat Bridge is off on this server"))
		}
		if l := t.h.cfg.Limiter; l != nil && !l.Allow(archTelegramRule, fmt.Sprintf("kb-arch-telegram:%d", v.UserID)) {
			return nil, connect.NewError(connect.CodeResourceExhausted, errors.New("rate_limited: at most 30 Telegram look-ups an hour; try again later"))
		}
		out, err := run(ctx, tg, v.UserID, in)
		if err != nil {
			return nil, archTelegramErr(err)
		}
		return out, nil
	})
}

// archTelegramErr is the tool error of a bridge error.
func archTelegramErr(err error) error {
	var limit *bridge.RateLimitError
	var input *bridge.InputError
	switch {
	case errors.As(err, &limit):
		return connect.NewError(connect.CodeResourceExhausted, fmt.Errorf("flood_wait: Telegram asks to wait %d seconds", int(limit.RetryAfter/time.Second)))
	case errors.As(err, &input):
		return invalidArg("invalid_arguments: %s", input.Message)
	case errors.Is(err, bridge.ErrNoSuchChannel):
		return connect.NewError(connect.CodeNotFound, errors.New("not_found: no public channel or group by that name"))
	case errors.Is(err, bridgeengine.ErrNoPublicChannelsAccount), errors.Is(err, bridge.ErrSessionRevoked):
		return connect.NewError(connect.CodeFailedPrecondition, errors.New("no_telegram: the owner has no signed-in Telegram account in Chat"))
	case errors.Is(err, bridge.ErrNotAllowed):
		return connect.NewError(connect.CodePermissionDenied, errors.New("not_allowed: Telegram refused it"))
	}
	return err
}

func archChannelsShown(list []bridge.PublicChannel) map[string]any {
	out := make([]archTelegramChannel, len(list))
	for i, c := range list {
		out[i] = archTelegramChannel{Username: c.Username, Title: c.Title, Participants: c.Participants}
	}
	return map[string]any{"channels": out}
}

func addKBArchTelegramSearch(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_arch_telegram_search", Title: "Find public Telegram channels for the Architecture menu", Annotations: readOnly,
		Description: "For tunelo's architecture reader only: find public Telegram channels and groups by words, on the owner's Telegram account, at most 20, each with its public name (username), title and member count. Joins nothing. Shares a budget of 30 calls an hour with kb_arch_telegram_similar and kb_arch_telegram_sample. Any other machine gets kb_arch_not_reader."},
		archTelegramRun(t, func(in archTelegramSearchInput) int64 { return in.MachineID },
			func(ctx context.Context, tg ArchTelegram, owner int64, in archTelegramSearchInput) (any, error) {
				list, err := tg.SearchPublicChannels(ctx, owner, in.Query)
				if err != nil {
					return nil, err
				}
				return archChannelsShown(list), nil
			}))
}

func addKBArchTelegramSimilar(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_arch_telegram_similar", Title: "Public Telegram channels similar to one", Annotations: readOnly,
		Description: "For tunelo's architecture reader only: the public channels Telegram recommends next to a public channel, at most 20, shaped like kb_arch_telegram_search. Joins nothing; same budget. Any other machine gets kb_arch_not_reader."},
		archTelegramRun(t, func(in archTelegramSimilarInput) int64 { return in.MachineID },
			func(ctx context.Context, tg ArchTelegram, owner int64, in archTelegramSimilarInput) (any, error) {
				list, err := tg.SimilarChannels(ctx, owner, in.Username)
				if err != nil {
					return nil, err
				}
				return archChannelsShown(list), nil
			}))
}

func addKBArchTelegramSample(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_arch_telegram_sample", Title: "Read a sample of a public Telegram channel", Annotations: readOnly,
		Description: "For tunelo's architecture reader only: the text of the newest posts of a public channel or group (date RFC 3339 and text, newest first, posts without text left out), read without joining it, to score it as a candidate. Same budget. Any other machine gets kb_arch_not_reader."},
		archTelegramRun(t, func(in archTelegramSampleInput) int64 { return in.MachineID },
			func(ctx context.Context, tg ArchTelegram, owner int64, in archTelegramSampleInput) (any, error) {
				limit := in.Limit
				if limit == 0 {
					limit = archSampleDefault
				}
				posts, err := tg.SampleChannel(ctx, owner, in.Username, limit)
				if err != nil {
					return nil, err
				}
				out := make([]archTelegramPost, len(posts))
				for i, p := range posts {
					out[i] = archTelegramPost{Date: p.Date.UTC().Format(time.RFC3339), Text: p.Text}
				}
				return map[string]any{"posts": out}, nil
			}))
}
