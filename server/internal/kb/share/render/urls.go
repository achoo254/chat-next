package render

import (
	"net/url"
	"regexp"
	"strings"
)

// externalRel goes on every link that leaves the share host.
const externalRel = "ugc nofollow noopener noreferrer"

var (
	// sharedTextPath is the only internal path a link may reach: a shared
	// text or its slides. Neither "..", a query nor /auth can match.
	sharedTextPath = regexp.MustCompile(`^/d/[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}(?:/present)?$`)
	// imageURLPattern is the ticketed image URL a resolver must return.
	imageURLPattern = regexp.MustCompile(`^/i/[A-Za-z0-9_-]{1,200}$`)
)

// classifyURL is an allow-list, not a block-list. raw must already be
// decoded (entities, backslash escapes) as the browser would see it. It
// accepts http(s) with a host and no userinfo, mailto, an in-page #anchor
// and a shared text path; it returns the normalized URL and whether it
// leaves the share host.
func classifyURL(raw string) (u string, external, ok bool) {
	if len(raw) > 2048 {
		return "", false, false
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f || r == '\\' {
			return "", false, false
		}
	}
	s := strings.TrimSpace(raw)
	p, err := url.Parse(s)
	if err != nil {
		return "", false, false
	}
	switch {
	case (p.Scheme == "https" || p.Scheme == "http") && p.Host != "" && p.User == nil:
		return p.String(), true, true
	case p.Scheme == "mailto" && p.Opaque != "":
		return p.String(), true, true
	case p.Scheme == "" && p.Host == "" && strings.HasPrefix(s, "#"):
		return p.String(), false, true
	case p.Scheme == "" && p.Host == "" && p.RawQuery == "" && strings.HasPrefix(s, "/d/") && sharedTextPath.MatchString(p.Path):
		return p.String(), false, true
	}
	return "", false, false
}
