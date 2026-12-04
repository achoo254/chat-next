package machineapi

import (
	"context"
	"errors"
	"strings"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kbmeaning"
	"connectrpc.com/connect"
)

// kbSearches stands in for kbmeaning.Coordinator.
type kbSearches struct {
	refused []int64
	claims  int
}

func (k *kbSearches) Wait(context.Context, int64, int64) bool { return true }

func (k *kbSearches) Claim(_ context.Context, _, _ int64, _ string) (kbmeaning.Claim, error) {
	k.claims++
	return kbmeaning.Claim{WorkID: "w1", Query: "q", Documents: []kbmeaning.Candidate{{Ref: "D1", Title: "t"}}, MsLeft: 3000, ValidForMs: 500}, nil
}

func (k *kbSearches) Refuse(owner int64) { k.refused = append(k.refused, owner) }

func (k *kbSearches) Passages(context.Context, int64, int64, string, []string) ([]kbmeaning.Passage, error) {
	return nil, kbmeaning.ErrWorkNotFound
}

func (k *kbSearches) Put(int64, string, []kbmeaning.Hit, bool) error { return nil }

func withScope(scope string) func(map[string]any) string {
	return func(c map[string]any) string { c["scope"] = scope; return "" }
}

// The poll needs only the machine secret; the reads also need the owner's
// token of tunelo-agent with kb:read. A token without kb:read ends the
// owner's waiting search as no_permission.
func TestKBSearchNeedsTheOwnersToken(t *testing.T) {
	e := newEnv(t)
	fake := &kbSearches{}
	e.svc.cfg.KBSearches = fake
	_, secret := e.register()
	ctx := context.Background()

	poll := connect.NewRequest(&appv1.WaitForKbWorkRequest{})
	poll.Header().Set("Authorization", "Bearer "+secret)
	if res, err := e.client.WaitForKbWork(ctx, poll); err != nil || !res.Msg.GetKbSearch() {
		t.Fatalf("WaitForKbWork = %v, %v", res, err)
	}

	claim := func(token string) error {
		req := connect.NewRequest(&appv1.ClaimKbSearchRequest{})
		req.Header().Set("Authorization", "Bearer "+secret)
		if token != "" {
			req.Header().Set(accountTokenHeader, token)
		}
		_, err := e.client.ClaimKbSearch(ctx, req)
		return err
	}
	if err := claim(""); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("no token: %v, want unauthenticated", err)
	}
	if err := claim(e.token("acc_someone_else", withScope("chat:read kb:read"))); connect.CodeOf(err) != connect.CodePermissionDenied ||
		!strings.Contains(err.Error(), "wrong_account") {
		t.Fatalf("token of another account: %v, want wrong_account", err)
	}
	if err := claim(e.token(ownerSub, func(c map[string]any) string {
		c["client_id"] = "some-mcp-client"
		c["scope"] = "chat:read kb:read"
		return ""
	})); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("another client's token: %v, want permission_denied", err)
	}
	if err := claim(e.token(ownerSub)); connect.CodeOf(err) != connect.CodePermissionDenied ||
		!strings.Contains(err.Error(), "insufficient_scope") {
		t.Fatalf("token without kb:read: %v, want insufficient_scope", err)
	}
	if len(fake.refused) != 2 || fake.refused[0] != e.userID || fake.claims != 0 {
		t.Fatalf("refused %v, claims %d; want the owner's search refused twice and nothing claimed", fake.refused, fake.claims)
	}

	req := connect.NewRequest(&appv1.ClaimKbSearchRequest{})
	req.Header().Set("Authorization", "Bearer "+secret)
	req.Header().Set(accountTokenHeader, e.token(ownerSub, withScope("chat:read machines:write kb:read")))
	res, err := e.client.ClaimKbSearch(ctx, req)
	if err != nil || res.Msg.GetWorkId() != "w1" || len(res.Msg.GetDocuments()) != 1 || res.Msg.GetValidForMs() != 500 {
		t.Fatalf("ClaimKbSearch = %v, %v", res, err)
	}

	pass := connect.NewRequest(&appv1.GetKbSearchPassagesRequest{WorkId: "w1", Refs: []string{"D1"}})
	pass.Header().Set("Authorization", "Bearer "+secret)
	pass.Header().Set(accountTokenHeader, e.token(ownerSub, withScope("kb:read")))
	if _, err := e.client.GetKbSearchPassages(ctx, pass); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("passages of a finished search: %v, want not_found", err)
	}

	put := connect.NewRequest(&appv1.PutKbSearchResultRequest{WorkId: "w1", Hits: []*appv1.KbSearchRelevance{{Ref: "P1", Relevance: 1.5}}})
	put.Header().Set("Authorization", "Bearer "+secret)
	put.Header().Set(accountTokenHeader, e.token(ownerSub, withScope("kb:read")))
	if _, err := e.client.PutKbSearchResult(ctx, put); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("relevance 1.5: %v, want invalid_argument", err)
	}
}

func TestKBSearchOffWithoutKnowledgeBase(t *testing.T) {
	e := newEnv(t)
	_, secret := e.register()
	req := connect.NewRequest(&appv1.WaitForKbWorkRequest{})
	req.Header().Set("Authorization", "Bearer "+secret)
	_, err := e.client.WaitForKbWork(context.Background(), req)
	var ce *connect.Error
	if !errors.As(err, &ce) || ce.Code() != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "kb_disabled") {
		t.Fatalf("WaitForKbWork without a knowledge base: %v, want kb_disabled", err)
	}
}
