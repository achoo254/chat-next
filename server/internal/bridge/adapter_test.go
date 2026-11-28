package bridge

import (
	"context"
	"testing"

	"app.local/server/internal/bridge/feature"
)

// stub proves the Adapter interface is satisfiable without any app SDK.
type stub struct{}

func (stub) Name() string { return "stub" }
func (stub) Features() map[feature.Feature]feature.Support {
	return map[feature.Feature]feature.Support{feature.Messages: {In: true}}
}
func (stub) Login(context.Context, string, map[string]string) (LoginStep, error) {
	return LoginStep{Kind: StepDone}, nil
}
func (stub) Logout(context.Context, Account) error { return nil }
func (stub) ListConversations(context.Context, Account) ([]Conversation, error) {
	return nil, nil
}
func (stub) Backfill(context.Context, Account, string, Cursor, int) (Page, error) {
	return Page{Done: true}, nil
}
func (stub) Subscribe(context.Context, Account, chan<- Event) error { return nil }
func (stub) FetchMedia(context.Context, Account, string) (MediaStream, error) {
	return nil, nil
}

var _ Adapter = stub{}

func TestFeaturesOfIsWhatTheAdapterDeclares(t *testing.T) {
	sup := FeaturesOf(stub{})
	if !sup[feature.Messages].In || sup[feature.Messages].Out {
		t.Fatalf("messages = %+v, want in only", sup[feature.Messages])
	}
	if _, ok := sup[feature.Pins]; ok {
		t.Fatalf("pins are listed for an adapter that does not declare them: %v", sup)
	}
}

// sender proves a Sender can be added without touching the Adapter interface.
type sender struct{ stub }

func (sender) Features() map[feature.Feature]feature.Support {
	return map[feature.Feature]feature.Support{feature.Messages: {In: true, Out: true}}
}
func (sender) SendMessage(context.Context, Account, OutMessage) (SentRef, error) {
	return SentRef{}, nil
}
func (sender) EditMessage(context.Context, Account, EditRequest) error { return nil }
func (sender) DeleteMessages(context.Context, Account, Delete) error   { return nil }

var _ Sender = sender{}

func TestSendIsAFeatureNotARequirement(t *testing.T) {
	if FeaturesOf(stub{})[feature.Messages].Out {
		t.Fatal("an adapter without Sender must not declare messages out")
	}
	if !FeaturesOf(sender{})[feature.Messages].Out {
		t.Fatal("a Sender declares messages out")
	}
}

// topicReader proves topics are a feature, not a requirement of Adapter.
type topicReader struct{ stub }

func (topicReader) Features() map[feature.Feature]feature.Support {
	return map[feature.Feature]feature.Support{feature.Messages: {In: true}, feature.Topics: {In: true}}
}
func (topicReader) ListTopics(context.Context, Account, string) ([]Topic, error) {
	return nil, nil
}

var _ TopicReader = topicReader{}

func TestTopicsAreAFeatureNotARequirement(t *testing.T) {
	if FeaturesOf(stub{})[feature.Topics].In {
		t.Fatal("an adapter without TopicReader must not declare topics in")
	}
	if !FeaturesOf(topicReader{})[feature.Topics].In {
		t.Fatal("a TopicReader declares topics in")
	}
}
