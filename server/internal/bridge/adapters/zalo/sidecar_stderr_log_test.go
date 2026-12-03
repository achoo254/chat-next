package zalo

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"
)

// stderrLog runs logStderr over input and returns what it logged.
func stderrLog(input string) string {
	var out bytes.Buffer
	logStderr(strings.NewReader(input), slog.New(slog.NewTextHandler(&out, &slog.HandlerOptions{Level: slog.LevelInfo})))
	return out.String()
}

func TestLogStderrNamesTheBlockedHost(t *testing.T) {
	got := stderrLog("blocked registry.npmjs.org\n")
	if !strings.Contains(got, "connection blocked by its egress guard") || !strings.Contains(got, "host=registry.npmjs.org") {
		t.Fatalf("a blocked host name must be logged, got %q", got)
	}
}

func TestLogStderrReportsHowANameLookupEnded(t *testing.T) {
	for _, result := range []string{"ok", "empty", "failed"} {
		got := stderrLog("lookup " + result + "\n")
		if !strings.Contains(got, "peer name lookup") || !strings.Contains(got, "result="+result) {
			t.Errorf("lookup %s: got %q", result, got)
		}
	}
}

func TestLogStderrBlockedWithoutAPlainNameLogsNoText(t *testing.T) {
	lines := []string{"blocked\n", "blocked unix-socket\n", "blocked 10.9.8.7\n", "blocked ::1\n", "blocked evil host with spaces\n", "blocked a=b\"c\n"}
	for _, line := range lines {
		got := stderrLog(line)
		if !strings.Contains(got, "connection blocked by its egress guard") {
			t.Fatalf("%q: the block must still be reported, got %q", line, got)
		}
		if strings.Contains(got, "host=") {
			t.Fatalf("%q: only a plain DNS name may be logged as the host, got %q", line, got)
		}
	}
}

func TestLogStderrKeepsDroppingUnexpectedLines(t *testing.T) {
	if got := stderrLog("cookie=secret\n"); got != "" {
		t.Fatalf("an unexpected line must not reach the log at info level, got %q", got)
	}
}

func TestLogStderrSaysWhyAHistoryReadFailedOnlyInItsOwnWords(t *testing.T) {
	for _, reason := range []string{"zalo 114", "zalo -1", "http 502", "network", "shape", "other"} {
		got := stderrLog("history failed " + reason + "\n")
		if !strings.Contains(got, "zalo history read failed") || !strings.Contains(got, `reason="`+reason+`"`) && !strings.Contains(got, "reason="+reason) {
			t.Errorf("%s: got %q", reason, got)
		}
	}
	for _, line := range []string{"history failed group 123 not found\n", "history failed zalo 1 text\n"} {
		if got := stderrLog(line); strings.Contains(got, "history read failed") {
			t.Errorf("%q must not be logged as it is, got %q", line, got)
		}
	}
}
