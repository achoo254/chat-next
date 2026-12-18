package botadmin_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/botadmin"
	"app.local/server/internal/bottest"
	"connectrpc.com/connect"
)

var assistantSpec = botadmin.SystemBot{
	Role:     botadmin.RoleAssistant,
	Username: "helper_bot", Name: "Helper", Description: "Hi", About: "About",
	Commands: []botadmin.CommandSet{{Scope: botadmin.ScopeDefault, Commands: []botadmin.Command{{Command: "start", Description: "Start"}}}},
}

func TestSystemBotIsNobodysBot(t *testing.T) {
	env := bottest.New(t)
	ctx := context.Background()
	sys, err := env.Admin.EnsureSystemBot(ctx, assistantSpec)
	if err != nil {
		t.Fatal(err)
	}
	if !sys.System || sys.OwnerID != sys.ID || sys.Tier() != botadmin.TierInternal || len(sys.Commands) != 1 {
		t.Fatalf("assistant = %+v", sys)
	}
	// No token: nobody calls the Bot API as the assistant.
	if _, err := env.Admin.Authenticate(ctx, fmt.Sprintf("%d:%s", sys.ID, strings.Repeat("a", 40))); !errors.Is(err, botadmin.ErrBadToken) {
		t.Fatalf("authenticate: %v", err)
	}
	// Not managed through the Console, even by itself.
	name := "Changed"
	if _, err := env.Admin.UpdateBot(ctx, sys.ID, &appv1.UpdateBotRequest{BotId: sys.ID, Name: &name}); codeOf(err) != connect.CodeNotFound {
		t.Fatalf("update: %v", err)
	}
	if err := env.Admin.DeleteBot(ctx, sys.ID, time.Now(), sys.ID); codeOf(err) != connect.CodeNotFound {
		t.Fatalf("delete: %v", err)
	}
	// A user still creates their full allowance of bots.
	owner := env.User("owner")
	for i := range botadmin.BotsPerOwnerMax {
		if _, err := env.Admin.CreateBot(ctx, owner, fmt.Sprintf("b%02d_bot", i), "B"); err != nil {
			t.Fatalf("bot %d: %v", i, err)
		}
	}
	mine, err := env.Admin.ListMyBots(ctx, owner)
	if err != nil || len(mine) != botadmin.BotsPerOwnerMax {
		t.Fatalf("owner's bots = %d, %v", len(mine), err)
	}
	// Starting again keeps the account and applies the new profile.
	renamed := assistantSpec
	renamed.Name = "Helper 2"
	again, err := env.Admin.EnsureSystemBot(ctx, renamed)
	if err != nil || again.ID != sys.ID || again.Name != "Helper 2" {
		t.Fatalf("ensure again = %+v, %v", again, err)
	}
}

func TestSystemBotUsernameHeldByAUser(t *testing.T) {
	env := bottest.New(t)
	env.User("helper_bot")
	if _, err := env.Admin.EnsureSystemBot(context.Background(), assistantSpec); !errors.Is(err, botadmin.ErrSystemUsernameTaken) {
		t.Fatalf("ensure = %v", err)
	}
}

// Two system bots of different roles live side by side: each start finds
// its own by role, neither shows among a user's bots, and a role or
// username clash is refused.
func TestSystemBotsByRole(t *testing.T) {
	env := bottest.New(t)
	ctx := context.Background()
	assistant, err := env.Admin.EnsureSystemBot(ctx, assistantSpec)
	if err != nil {
		t.Fatal(err)
	}
	newsSpec := botadmin.SystemBot{Role: "news", Username: "news_bot", Name: "News", Description: "News", About: "News"}
	news, err := env.Admin.EnsureSystemBot(ctx, newsSpec)
	if err != nil {
		t.Fatal(err)
	}
	if news.ID == assistant.ID || !news.System || news.Username != "news_bot" {
		t.Fatalf("news bot = %+v", news)
	}
	// Starting again finds each by its role.
	again, err := env.Admin.EnsureSystemBot(ctx, assistantSpec)
	if err != nil || again.ID != assistant.ID || again.Name != "Helper" {
		t.Fatalf("assistant again = %+v, %v", again, err)
	}
	newsAgain, err := env.Admin.EnsureSystemBot(ctx, newsSpec)
	if err != nil || newsAgain.ID != news.ID {
		t.Fatalf("news again = %+v, %v", newsAgain, err)
	}
	// Neither is anyone's bot.
	for _, id := range []int64{assistant.ID, news.ID} {
		if mine, err := env.Admin.ListMyBots(ctx, id); err != nil || len(mine) != 0 {
			t.Fatalf("bots of %d = %v, %v", id, mine, err)
		}
	}
	// A third role cannot take a username held by a system bot.
	clash := newsSpec
	clash.Role = "other"
	if _, err := env.Admin.EnsureSystemBot(ctx, clash); !errors.Is(err, botadmin.ErrSystemUsernameTaken) {
		t.Fatalf("username clash = %v", err)
	}
	// A role is required.
	noRole := newsSpec
	noRole.Role = ""
	if _, err := env.Admin.EnsureSystemBot(ctx, noRole); err == nil {
		t.Fatal("a system bot without a role was ensured")
	}
}

// A live system bot whose role the server no longer runs is listed as
// retired; deleting it with its private chats leaves the assistant alone,
// releases its username, and the next start finds nothing to do.
func TestRetiredSystemBot(t *testing.T) {
	env := bottest.New(t)
	ctx := context.Background()
	assistant, err := env.Admin.EnsureSystemBot(ctx, assistantSpec)
	if err != nil {
		t.Fatal(err)
	}
	old, err := env.Admin.EnsureSystemBot(ctx, botadmin.SystemBot{Role: "news", Username: "news_bot", Name: "News", Description: "News", About: "News"})
	if err != nil {
		t.Fatal(err)
	}
	person := env.User("reader")
	created, _, err := env.Chat.CreatePrivate(ctx, person, old.ID)
	if err != nil {
		t.Fatal(err)
	}
	chatID := created.GetId()
	ids, err := env.Admin.LiveRetiredSystemBots(ctx)
	if err != nil || len(ids) != 1 || ids[0] != old.ID {
		t.Fatalf("retired = %v, %v", ids, err)
	}
	if n, err := env.Chat.DeleteBotChats(ctx, old.ID); err != nil || n != 1 {
		t.Fatalf("chats deleted = %d, %v", n, err)
	}
	if err := env.Admin.DeleteSystemBot(ctx, old.ID); err != nil {
		t.Fatal(err)
	}
	// The assistant is a role the server runs: left as it is.
	if err := env.Admin.DeleteSystemBot(ctx, assistant.ID); err != nil {
		t.Fatal(err)
	}
	var chatGone, botGone, assistantLive bool
	var username string
	if err := env.Store.Pool().QueryRow(ctx, `
		SELECT (SELECT deleted_at IS NOT NULL FROM chats WHERE id = $1),
			(SELECT deleted_at IS NOT NULL FROM bots WHERE user_id = $2),
			(SELECT deleted_at IS NULL FROM bots WHERE user_id = $3),
			(SELECT username FROM users WHERE id = $2)`, chatID, old.ID, assistant.ID).Scan(&chatGone, &botGone, &assistantLive, &username); err != nil {
		t.Fatal(err)
	}
	if !chatGone || !botGone || !assistantLive || username == "news_bot" {
		t.Fatalf("chat gone %v, bot gone %v, assistant live %v, username %q", chatGone, botGone, assistantLive, username)
	}
	if ids, err := env.Admin.LiveRetiredSystemBots(ctx); err != nil || len(ids) != 0 {
		t.Fatalf("retired again = %v, %v", ids, err)
	}
}
