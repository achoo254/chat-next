package push

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode"
)

func TestNotifyIntelHot(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	an, binh := e.User("an_user"), e.User("binh_user")
	phone := e.device(an, LocaleVI)
	laptop := e.device(an, LocaleEN)
	other := e.device(binh, LocaleVI)
	n, err := e.svc.NotifyIntelHot(ctx, an, IntelHotNotice{At: time.UnixMilli(1000)})
	if err != nil || n != 2 {
		t.Fatalf("queued %d: %v", n, err)
	}
	jobs := e.planned()
	if len(jobsFor(jobs, other)) != 0 {
		t.Fatal("pushed to another user")
	}
	for _, c := range []struct {
		target device
		body   string
	}{{phone, "Có tin an ninh cần xem"}, {laptop, "There is security news to look at"}} {
		got := jobsFor(jobs, c.target)
		if len(got) != 1 {
			t.Fatalf("%d pushes", len(got))
		}
		p := payloadOf(t, got[0], c.target)
		want := Payload{Kind: KindIntelHot, Title: appName, Body: c.body, Tag: "intel-hot", URL: "/kb/intel", Timestamp: 1000}
		if p != want {
			t.Fatalf("payload %+v", p)
		}
	}
	// One general line in every language: no number, nothing of the news.
	for _, locale := range []string{LocaleVI, LocaleEN, LocaleZhCN} {
		if body := copies[locale].intelHot; body == "" || strings.ContainsFunc(body, unicode.IsDigit) {
			t.Fatalf("%s: %q", locale, body)
		}
	}
}
