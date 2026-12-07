package media

import (
	"bytes"
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
)

type quotaNotice struct {
	owner, used, quota int64
	full               bool
}

type recordingNotifier struct {
	mu   sync.Mutex
	got  []quotaNotice
	sent chan struct{}
}

func (n *recordingNotifier) NotifyStorageQuota(_ context.Context, userID, used, quota int64, full bool) error {
	n.mu.Lock()
	n.got = append(n.got, quotaNotice{userID, used, quota, full})
	n.mu.Unlock()
	n.sent <- struct{}{}
	return nil
}

func (n *recordingNotifier) wait(t *testing.T) quotaNotice {
	t.Helper()
	select {
	case <-n.sent:
	case <-time.After(5 * time.Second):
		t.Fatal("no storage quota notice")
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.got[len(n.got)-1]
}

// A user is told once when their storage is almost full and once when an
// upload is refused for the quota, not at every upload after.
func TestQuotaNoticeAlmostFullAndFullOncePerDay(t *testing.T) {
	s, _ := newTestService(t)
	n := &recordingNotifier{sent: make(chan struct{}, 10)}
	s.SetQuotaNotifier(n)
	ctx := t.Context()
	pdf := func(fill string) StreamUpload {
		return StreamUpload{Kind: appv1.MediaKind_MEDIA_KIND_DOCUMENT, Body: bytes.NewReader([]byte("%PDF-1.4\n" + strings.Repeat(fill, 100)))}
	}
	s.cfg.UserQuotaBytes = 220 // two files of 109 bytes fit; the second passes 90%
	if _, err := s.UploadStream(ctx, 9, pdf("a")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.UploadStream(ctx, 9, pdf("b")); err != nil {
		t.Fatal(err)
	}
	if got := n.wait(t); got.owner != 9 || got.full || got.quota != 220 {
		t.Fatalf("almost full notice = %+v", got)
	}
	if _, err := s.UploadStream(ctx, 9, pdf("c")); err == nil {
		t.Fatal("an upload over the quota was stored")
	}
	if got := n.wait(t); got.owner != 9 || !got.full {
		t.Fatalf("full notice = %+v", got)
	}
	if _, err := s.UploadStream(ctx, 9, pdf("d")); err == nil {
		t.Fatal("an upload over the quota was stored")
	}
	select {
	case <-n.sent:
		t.Fatalf("told again within a day: %+v", n.got)
	case <-time.After(200 * time.Millisecond):
	}
}
