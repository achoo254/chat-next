package push

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode"
)

func TestNotifyMetricAlert(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	an, binh := e.User("an_user"), e.User("binh_user")
	phone := e.device(an, LocaleVI)
	laptop := e.device(an, LocaleEN)
	other := e.device(binh, LocaleVI)
	n, err := e.svc.NotifyMetricAlert(ctx, an, MetricAlertNotice{BoardID: 7, Kind: "swing", At: time.UnixMilli(1000)})
	if err != nil || n != 2 {
		t.Fatalf("queued %d: %v", n, err)
	}
	jobs := e.planned()
	if len(jobsFor(jobs, other)) != 0 {
		t.Fatal("pushed to another user")
	}
	for _, target := range []device{phone, laptop} {
		got := jobsFor(jobs, target)
		if len(got) != 1 {
			t.Fatalf("%d pushes", len(got))
		}
		p := payloadOf(t, got[0], target)
		if p.Kind != KindMetricAlert || p.Tag != "metric-alert:7" || p.Body == "" || p.ChatID != 0 || p.URL != "" {
			t.Fatalf("payload %+v", p)
		}
		// The push names the kind of alert only: no number.
		if strings.ContainsFunc(p.Body, unicode.IsDigit) {
			t.Fatalf("a number in the push: %q", p.Body)
		}
	}
	for _, locale := range []string{LocaleVI, LocaleEN, LocaleZhCN} {
		for _, kind := range []string{"silence", "swing", "template_error"} {
			if body := copies[locale].metricAlert[kind]; body == "" || strings.ContainsFunc(body, unicode.IsDigit) {
				t.Fatalf("%s %s: %q", locale, kind, body)
			}
		}
	}
}
