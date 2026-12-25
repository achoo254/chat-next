package chat

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"unicode/utf16"

	"google.golang.org/protobuf/proto"

	appv1 "app.local/server/gen/app/v1"
)

// quoteUnitsMax is the longest quoted part of a reply, in UTF-16 code units
// (Telegram's limit too).
const quoteUnitsMax = 1024

// quoteStyles are the entities a quoted part keeps: Telegram compares exactly
// these when a reply quotes one of its messages.
var quoteStyles = map[appv1.EntityType]bool{
	appv1.EntityType_ENTITY_TYPE_BOLD:      true,
	appv1.EntityType_ENTITY_TYPE_ITALIC:    true,
	appv1.EntityType_ENTITY_TYPE_UNDERLINE: true,
	appv1.EntityType_ENTITY_TYPE_STRIKE:    true,
	appv1.EntityType_ENTITY_TYPE_SPOILER:   true,
}

// replyQuote is the part of the message at replyTo that m's reply quotes, read
// from that message so nobody is quoted saying what they did not. A text the
// message does not hold (it was edited meanwhile) or that m cannot see gives
// nil: the reply still goes, answering the whole message.
func (s *Service) replyQuote(ctx context.Context, q querier, m *memberRow, chatID, replyTo int64, want *appv1.ReplyQuote) (*appv1.ReplyQuote, error) {
	if want.GetText() == "" || replyTo == 0 {
		return nil, nil
	}
	if len(utf16.Encode([]rune(want.GetText()))) > quoteUnitsMax {
		return nil, errInvalid("a quote holds at most %d characters", quoteUnitsMax)
	}
	if replyTo < m.VisibleFrom {
		return nil, nil
	}
	source, err := s.liveMessage(ctx, q, chatID, replyTo)
	if err != nil {
		return nil, err
	}
	content := &appv1.Message{}
	if len(source.Content) > 0 {
		if err := proto.Unmarshal(source.Content, content); err != nil {
			return nil, fmt.Errorf("chat: decode message: %w", err)
		}
	}
	return quoteOf(source.Text, content.GetEntities(), want), nil
}

// quoteOf finds want in text, at its offset or else where it first appears,
// with the styling it has there; nil when text does not hold it.
func quoteOf(text string, ents []*appv1.MessageEntity, want *appv1.ReplyQuote) *appv1.ReplyQuote {
	quoted := want.GetText()
	if strings.TrimSpace(quoted) == "" {
		return nil
	}
	length := len(utf16.Encode([]rune(quoted)))
	offset := int(want.GetOffset())
	if utf16Slice(text, offset, length) != quoted {
		i := strings.Index(text, quoted)
		if i < 0 {
			return nil
		}
		offset = len(utf16.Encode([]rune(text[:i])))
	}
	out := &appv1.ReplyQuote{Text: quoted, Offset: int32(offset)} //nolint:gosec // within a message
	for _, e := range ents {
		start := max(int(e.GetOffset()), offset)
		end := min(int(e.GetOffset())+int(e.GetLength()), offset+length)
		if quoteStyles[e.GetType()] && start < end {
			out.Entities = append(out.Entities, &appv1.MessageEntity{Type: e.GetType(),
				Offset: int32(start - offset), Length: int32(end - start)}) //nolint:gosec // within a message
		}
	}
	return out
}

// importedQuote is the quote of a reply as the other app sent it, or nil when
// Chat cannot keep it. The other app already checked it against its message.
func importedQuote(q *appv1.ReplyQuote) *appv1.ReplyQuote {
	if strings.TrimSpace(q.GetText()) == "" || strings.ContainsRune(q.GetText(), 0) ||
		len(utf16.Encode([]rune(q.GetText()))) > quoteUnitsMax {
		return nil
	}
	ents := slices.DeleteFunc(slices.Clone(q.GetEntities()), func(e *appv1.MessageEntity) bool { return !quoteStyles[e.GetType()] })
	return &appv1.ReplyQuote{Text: q.GetText(), Offset: max(q.GetOffset(), 0), Entities: ents}
}
