package kb

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
)

// The scope of a memory topic, beside the chat it may belong to (chat:N):
// a topic tagged repo:<id> holds what is true of one code repository, the
// same on every machine that has a clone of it (the id is the clone's
// remote, "host/owner/name", so a Windows and a Mac path of one repository
// meet); one tagged machine:<name> holds what is true of one machine only.
// A topic with neither is of every chat, repository and machine. The
// machines that sync the memory of their AI tools (tunelo) read every
// scope; a chat session reads the topics of every scope that is not a
// repository or a machine, as before.

var (
	repoTagPattern    = regexp.MustCompile(`^repo:([a-z0-9][a-z0-9.-]*(?:/[a-z0-9._-]+){1,4})$`)
	machineTagPattern = regexp.MustCompile(`^machine:([a-z0-9][a-z0-9-]{0,39})$`)
)

// MemoryScope says which repository and machine a topic is of; both ""
// for a topic of everywhere.
type MemoryScope struct {
	Repo    string `json:"repo,omitempty"`
	Machine string `json:"machine,omitempty"`
}

// broad reports a topic of everywhere (no repository, no machine).
func (sc MemoryScope) broad() bool { return sc.Repo == "" && sc.Machine == "" }

// validate checks a scope as AI or a machine names it, lower-cased.
func (sc *MemoryScope) validate() error {
	sc.Repo = strings.ToLower(strings.TrimSpace(sc.Repo))
	sc.Machine = strings.ToLower(strings.TrimSpace(sc.Machine))
	if sc.Repo != "" && (!repoTagPattern.MatchString("repo:"+sc.Repo) || len("repo:"+sc.Repo) > MaxTagChars || dotSegment(sc.Repo)) {
		return invalid("repo must be the clone's remote as host/owner/name, lower case, at most %d characters", MaxTagChars-len("repo:"))
	}
	if sc.Machine != "" && !machineTagPattern.MatchString("machine:"+sc.Machine) {
		return invalid("machine must be 1 to 40 lower-case letters, digits or hyphens")
	}
	return nil
}

// dotSegment reports a repo id with a "." or ".." part, which names no
// remote and would climb out of a folder a machine builds from the id.
func dotSegment(repo string) bool {
	for part := range strings.SplitSeq(repo, "/") {
		if part == "." || part == ".." {
			return true
		}
	}
	return false
}

// tags are the tags that say the scope.
func (sc MemoryScope) tags() []string {
	var out []string
	if sc.Repo != "" {
		out = append(out, "repo:"+sc.Repo)
	}
	if sc.Machine != "" {
		out = append(out, "machine:"+sc.Machine)
	}
	return out
}

// scopeOfTags is the scope a topic's tags say.
func scopeOfTags(tags []string) MemoryScope {
	var sc MemoryScope
	for _, t := range tags {
		t = strings.ToLower(t)
		if m := repoTagPattern.FindStringSubmatch(t); m != nil && sc.Repo == "" {
			sc.Repo = m[1]
		}
		if m := machineTagPattern.FindStringSubmatch(t); m != nil && sc.Machine == "" {
			sc.Machine = m[1]
		}
	}
	return sc
}

// isScopeTag reports a tag that says a scope.
func isScopeTag(tag string) bool {
	tag = strings.ToLower(tag)
	return repoTagPattern.MatchString(tag) || machineTagPattern.MatchString(tag)
}

// setTopicScope replaces the scope tags of topic id (locked by the caller)
// with those of sc, leaving its other tags.
func (s *Service) setTopicScope(ctx context.Context, tx pgx.Tx, d Document, sc MemoryScope) error {
	var keep []string
	for _, t := range d.Tags {
		if !isScopeTag(t) {
			keep = append(keep, t)
		}
	}
	if len(keep)+len(sc.tags()) > MaxTags {
		return invalid("«%s» has too many tags to take a scope", d.Title)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM kb.tags WHERE document_id = $1 AND (lower(tag) LIKE 'repo:%' OR lower(tag) LIKE 'machine:%')`, d.ID); err != nil {
		return fmt.Errorf("kb: memory scope: %w", err)
	}
	if tags := sc.tags(); len(tags) > 0 {
		if _, err := tx.Exec(ctx, `INSERT INTO kb.tags (document_id, tag) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`, d.ID, tags); err != nil {
			return fmt.Errorf("kb: memory scope: %w", err)
		}
	}
	return s.reindex(ctx, tx, d.ID)
}
