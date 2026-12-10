package chatmcp

import (
	"context"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/replyassist"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// The contact profiles the owner keeps of the people of a chat, for the AI
// of that chat's panel to draft replies with: how the owner addresses each
// person, their role, department, projects and notes, and the AI summary
// where the reply assistant's rules let an AI read it. Listed only while
// profiles are served (Config.Profiles).

type chatProfilesInput struct {
	ChatID int64 `json:"chat_id" jsonschema:"the chat whose members' profiles to read"`
}

func profileTools() []toolDef {
	return []toolDef{
		{"get_contact_profiles", ScopeChatRead, func(s *mcp.Server, t *toolset) {
			addTool(s, t, &mcp.Tool{Name: "get_contact_profiles", Description: "The user's own notes on the people of a chat: how the user addresses each one, their role, department, projects, notes and a short summary of the relationship. Read them before drafting a reply in that chat.", Annotations: readOnly},
				func(ctx context.Context, in chatProfilesInput) (any, error) {
					if !t.c.hasAccount {
						return nil, errNoChatAccount
					}
					list, err := t.h.cfg.Profiles.ChatProfilesForAI(ctx, t.c.user.ID, in.ChatID)
					if err != nil {
						if wired, ok := replyassist.ConnectError(err); ok {
							return nil, wired
						}
						return nil, err
					}
					return &appv1.ListContactProfilesResponse{Profiles: list}, nil
				})
		}},
	}
}
