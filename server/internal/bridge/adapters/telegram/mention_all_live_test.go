package telegram

import (
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gotd/td/tg"
)

// TestLiveTelegramMentionAll measures how Telegram keeps the mentions an "@all" would
// be made of: mentions by user id put on invisible characters after the visible
// "@all", several mentions over the same "@all", and how many mentions one message
// keeps. Each message is read back for the mentions Telegram kept, then deleted for
// everyone at once. It logs only counts and kinds, never a name. By hand only:
//
//	BRIDGE_LIVE_MENTION_ALL=1 BRIDGE_LIVE_DIR=/some/dir TELEGRAM_API_ID=… TELEGRAM_API_HASH=… \
//	  go test ./internal/bridge/adapters/telegram -run LiveTelegramMentionAll -timeout 15m -v
//
// BRIDGE_LIVE_MENTION_GROUP is the title of the group made for tests (default
// "test group"); the test refuses any other group it cannot find by that exact title.
func TestLiveTelegramMentionAll(t *testing.T) {
	if os.Getenv("BRIDGE_LIVE_MENTION_ALL") == "" {
		t.Skip("set BRIDGE_LIVE_MENTION_ALL=1 to run against a real Telegram account")
	}
	title := os.Getenv("BRIDGE_LIVE_MENTION_GROUP")
	if title == "" {
		title = "test group"
	}
	ctx, a, acct := liveSession(t, "live-mention-all", 14*time.Minute)

	convs, err := a.ListConversations(ctx, acct)
	if err != nil {
		t.Fatal(err)
	}
	conv := ""
	for _, cv := range convs {
		if cv.Title == title {
			conv = cv.ID
			break
		}
	}
	if conv == "" {
		t.Fatalf("no conversation is titled %q", title)
	}
	members, _, err := a.ListMembers(ctx, acct, conv)
	if err != nil {
		t.Fatal(err)
	}

	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	api := c.live.api()
	peer, err := c.inputPeer(ctx, conv)
	if err != nil {
		t.Fatal(err)
	}
	var users []*tg.InputUser
	for _, m := range members {
		u, err := c.inputUser(m.Participant.ID)
		if err != nil {
			t.Logf("member skipped: %v", err)
			continue
		}
		users = append(users, u)
		t.Logf("member bot=%v self=%v", m.Participant.IsBot, m.Participant.IsSelf)
	}
	if len(users) == 0 {
		t.Fatal("no member of the group can be mentioned")
	}

	// try sends text with a mention of users[i%len] on each range, reads the message
	// back, logs how many mentions Telegram kept, and deletes it for everyone.
	try := func(name, text string, ranges [][2]int) {
		t.Helper()
		ents := make([]tg.MessageEntityClass, 0, len(ranges))
		for i, r := range ranges {
			ents = append(ents, &tg.InputMessageEntityMentionName{Offset: r[0], Length: r[1], UserID: users[i%len(users)]})
		}
		_, err := api.MessagesSendMessage(ctx, &tg.MessagesSendMessageRequest{
			Peer: peer, Message: text, Entities: ents, RandomID: time.Now().UnixNano()})
		if err != nil {
			t.Logf("%-22s sent=%3d  ERR %v", name, len(ranges), err)
			time.Sleep(3 * time.Second)
			return
		}
		hist, err := api.MessagesGetHistory(ctx, &tg.MessagesGetHistoryRequest{Peer: peer, Limit: 1})
		if err != nil {
			t.Fatalf("%s: read back: %v", name, err)
		}
		msgs, ok := hist.(tg.ModifiedMessagesMessages)
		if !ok || len(msgs.GetMessages()) == 0 {
			t.Fatalf("%s: read back: no message", name)
		}
		m, ok := msgs.GetMessages()[0].(*tg.Message)
		if !ok {
			t.Fatalf("%s: read back: %T", name, msgs.GetMessages()[0])
		}
		kept, other := 0, 0
		for _, e := range m.Entities {
			if _, ok := e.(*tg.MessageEntityMentionName); ok {
				kept++
			} else {
				other++
			}
		}
		t.Logf("%-22s sent=%3d  kept=%3d  other entities=%d  text runes=%d", name, len(ranges), kept, other, len([]rune(m.Message)))
		if _, err := api.MessagesDeleteMessages(ctx, &tg.MessagesDeleteMessagesRequest{Revoke: true, ID: []int{m.ID}}); err != nil {
			if ch, isChannel := peer.(*tg.InputPeerChannel); isChannel {
				_, err = api.ChannelsDeleteMessages(ctx, &tg.ChannelsDeleteMessagesRequest{
					Channel: &tg.InputChannel{ChannelID: ch.ChannelID, AccessHash: ch.AccessHash}, ID: []int{m.ID}})
			}
			if err != nil {
				t.Fatalf("%s: delete: %v", name, err)
			}
		}
		time.Sleep(3 * time.Second)
	}

	// One invisible character after "@all" per mention, each its own range.
	invisible := func(ch string, n int) (string, [][2]int) {
		ranges := make([][2]int, n)
		for i := range ranges {
			ranges[i] = [2]int{4 + i, 1}
		}
		return "@all" + strings.Repeat(ch, n), ranges
	}
	for _, ch := range []struct{ name, char string }{
		{"zwsp-200b", "\u200b"}, {"zwnj-200c", "\u200c"}, {"word-joiner-2060", "\u2060"},
	} {
		text, ranges := invisible(ch.char, len(users))
		try(ch.name, text, ranges)
	}

	// Several mentions over the same visible "@all".
	overlap := make([][2]int, len(users))
	for i := range overlap {
		overlap[i] = [2]int{0, 4}
	}
	try("overlap-on-@all", "@all", overlap)

	// How many mentions one message keeps.
	for _, n := range []int{20, 50, 100, 101, 150} {
		text, ranges := invisible("\u200b", n)
		try("cap-"+strconv.Itoa(n), text, ranges)
	}
}
