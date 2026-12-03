package engine

import (
	"context"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/feature"
	"app.local/server/internal/chat"
)

// keepServiceLines drops the system lines of a batch when the service feature does
// not receive for the chat; the other messages stay in order.
func (r *runner) keepServiceLines(ctx context.Context, l *chatLink, msgs []bridge.Message) ([]bridge.Message, error) {
	has := false
	for _, m := range msgs {
		if m.Service != nil {
			has = true
			break
		}
	}
	if !has {
		return msgs, nil
	}
	dir, err := r.e.db.featureDirection(ctx, r.account.ID, l.ExternalChat, feature.Service)
	if err != nil || dir.Receives() {
		return msgs, err
	}
	out := msgs[:0:0]
	for _, m := range msgs {
		if m.Service == nil {
			out = append(out, m)
		}
	}
	return out, nil
}

// serviceAction turns a system line of the other app into Chat's action. ok is false
// for a line that cannot be shown: a pin of a message Chat does not have.
func (r *runner) serviceAction(ctx context.Context, it *chat.ImportTx, l *chatLink, s *bridge.ServiceAction, from int64) (*appv1.MessageAction, bool, error) {
	users := func() ([]int64, error) {
		ids := make([]int64, 0, len(s.People))
		for _, p := range s.People {
			id, err := r.e.db.ensurePuppet(ctx, r.account, p)
			if err != nil {
				return nil, err
			}
			ids = append(ids, id)
		}
		return ids, nil
	}
	switch s.Kind {
	case bridge.ServiceMembersAdded, bridge.ServiceMemberLeft, bridge.ServiceMemberRemoved, bridge.ServiceJoinedByLink:
		// The line says who came or went; the member list follows at the next look.
		r.markMembersDue(l.ExternalChat)
	}
	switch s.Kind {
	case bridge.ServiceChatCreated:
		return &appv1.MessageAction{Kind: &appv1.MessageAction_ChatCreated{ChatCreated: &appv1.ActionChatCreated{Title: s.Title}}}, true, nil
	case bridge.ServiceMembersAdded:
		ids, err := users()
		if err != nil || len(ids) == 0 {
			return nil, false, err
		}
		return &appv1.MessageAction{Kind: &appv1.MessageAction_MembersAdded{MembersAdded: &appv1.ActionMembersAdded{UserIds: ids}}}, true, nil
	case bridge.ServiceMemberLeft:
		return &appv1.MessageAction{Kind: &appv1.MessageAction_MemberLeft{MemberLeft: &appv1.ActionMemberLeft{}}}, true, nil
	case bridge.ServiceMemberRemoved:
		ids, err := users()
		if err != nil || len(ids) == 0 {
			return nil, false, err
		}
		return &appv1.MessageAction{Kind: &appv1.MessageAction_MemberRemoved{MemberRemoved: &appv1.ActionMemberRemoved{UserId: ids[0], By: from}}}, true, nil
	case bridge.ServiceJoinedByLink:
		return &appv1.MessageAction{Kind: &appv1.MessageAction_JoinedByInvite{JoinedByInvite: &appv1.ActionJoinedByInvite{}}}, true, nil
	case bridge.ServiceTitleChanged:
		return &appv1.MessageAction{Kind: &appv1.MessageAction_TitleChanged{TitleChanged: &appv1.ActionTitleChanged{Title: s.Title}}}, true, nil
	case bridge.ServicePhotoChanged:
		return &appv1.MessageAction{Kind: &appv1.MessageAction_PhotoChanged{PhotoChanged: &appv1.ActionPhotoChanged{}}}, true, nil
	case bridge.ServicePhotoRemoved:
		return &appv1.MessageAction{Kind: &appv1.MessageAction_PhotoRemoved{PhotoRemoved: &appv1.ActionPhotoRemoved{}}}, true, nil
	case bridge.ServiceMessagePinned:
		target, err := lookupMessage(ctx, it.Tx(), r.account.ID, l.ExternalChat, s.MessageID)
		if err != nil || target == nil {
			return nil, false, err
		}
		return &appv1.MessageAction{Kind: &appv1.MessageAction_MessagePinned{MessagePinned: &appv1.ActionMessagePinned{Seq: target.Seq}}}, true, nil
	}
	return nil, false, nil
}

// ownEchoWindow is how far apart in time Chat's own system line and the other
// app's line of the same change made by the owner in Chat may be.
const ownEchoWindow = 5 * time.Minute

// linkOwnServiceEchoes drops the system lines of the owner that Chat already
// shows: a pin, rename or member change the owner made in Chat posts Chat's
// own line, and the other app's line of that change comes back moments later.
// The other app's line is linked to Chat's (so a later delete of it finds
// Chat's line) instead of being shown a second time. A line the owner made in
// the other app finds no line of Chat's and is imported as before.
func (r *runner) linkOwnServiceEchoes(ctx context.Context, it *chat.ImportTx, l *chatLink, fresh []bridge.Message, actions map[string]*appv1.MessageAction, senders map[string]int64) ([]bridge.Message, error) {
	claimed := map[int64]bool{}
	kept := fresh[:0:0]
	for _, m := range fresh {
		a := actions[m.ID]
		if a == nil || senders[m.From.ID] != r.account.OwnerID {
			kept = append(kept, m)
			continue
		}
		seqs, err := it.ServiceLinesNear(ctx, r.account.OwnerID, a, m.Date, ownEchoWindow)
		if err != nil {
			return nil, err
		}
		linked, err := linkedSeqs(ctx, it.Tx(), l.ChatID, seqs)
		if err != nil {
			return nil, err
		}
		echoOf := int64(0)
		for _, seq := range seqs {
			if !linked[seq] && !claimed[seq] {
				echoOf = seq
				break
			}
		}
		if echoOf == 0 {
			kept = append(kept, m)
			continue
		}
		claimed[echoOf] = true
		k := messageKey{r.account.ID, l.ExternalChat, m.ID}
		if err := insertMessage(ctx, it.Tx(), k, l.ChatID, echoOf, m.Version, ""); err != nil {
			return nil, err
		}
		// A reply to the other app's line that came before it now finds Chat's line.
		waiting, err := pendingReplies(ctx, it.Tx(), k)
		if err != nil {
			return nil, err
		}
		for _, seq := range waiting {
			if err := it.SetReply(ctx, seq, echoOf); err != nil {
				return nil, err
			}
		}
	}
	return kept, nil
}

// forwardHeader is Chat's "forwarded from" for a message the other app shows as
// forwarded: the author's puppet when the app names a person, else only the name.
// When the app sent the author without a name (Telegram updates in short form
// carry no users), the stand-in name is left out so clients show the puppet's
// own name, which is the real one once the person has been seen anywhere.
func (r *runner) forwardHeader(ctx context.Context, f *bridge.ForwardInfo) (*appv1.ForwardHeader, error) {
	h := &appv1.ForwardHeader{FromName: f.Name, Date: f.Date.Unix()}
	if f.From != nil {
		id, err := r.e.db.ensurePuppet(ctx, r.account, *f.From)
		if err != nil {
			return nil, err
		}
		h.FromUserId = id
		if f.From.NameUnknown && f.Name == f.From.Name {
			h.FromName = ""
		}
	}
	return h, nil
}
