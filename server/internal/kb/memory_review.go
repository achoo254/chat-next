package kb

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// The memory check («Kiểm tra trí nhớ»), run when the user asks for it: the
// user's AI reads the memory page by page (ReviewMemoryForAI), finds facts
// that repeat, contradict each other or may be outdated, and proposes
// changes; the user approves them on their device; ApplyMemoryReview then
// makes all of them in one transaction, or none when any topic changed
// since it was read. One undo token takes the whole batch back for 24
// hours (UndoMemory). The reasoning is AI's; this file only reads safely
// and checks that every change names exactly what it changes.

// ErrMemoryChanged refuses a batch of memory changes because a topic it
// names is no longer as it was read (its version, title or a line moved
// on); nothing of the batch was changed.
var ErrMemoryChanged = errors.New("kb: the memory changed since it was read; nothing was changed: read it again")

// Bounds of a memory review.
const (
	// ReviewPageDefault and ReviewPageMax are topics per page.
	ReviewPageDefault = 10
	ReviewPageMax     = 20
	// MaxReviewOffset bounds where a page starts: a machine syncing the
	// memory reads every topic (hundreds across repositories), far past the
	// bound of a search's pages.
	MaxReviewOffset = 100_000
	// reviewPageChars bounds the text of the lines of one page; a topic
	// alone longer than that comes with its first lines only.
	reviewPageChars = 30_000
	// MaxReviewChanges bounds a batch, MaxReviewLines the lines one change
	// names and MaxReviewEvidence the lines it cites.
	MaxReviewChanges  = 20
	MaxReviewLines    = 10
	MaxReviewEvidence = 5
	maxReviewReason   = 300
)

// The kinds of change of a memory review.
const (
	// ReviewRemoveLine takes lines out (a fact said twice, or one a later
	// fact replaced); evidence names the line that stays or replaces it.
	ReviewRemoveLine = "remove_line"
	// ReviewRewriteLine rewrites one line (After), keeping its date.
	ReviewRewriteLine = "rewrite_line"
	// ReviewMergeLines puts lines of one topic into one (After), at the
	// place of the first, dated as the newest of them.
	ReviewMergeLines = "merge_lines"
	// ReviewMarkOutdated keeps a dated line and says it may be outdated;
	// evidence must be a later dated line.
	ReviewMarkOutdated = "mark_outdated"
	// ReviewMergeTopics moves the lines of a topic (Source) to the end of
	// another and puts the emptied topic in the trash.
	ReviewMergeTopics = "merge_topics"
	// ReviewSetScope makes a topic one of every repository and machine, of
	// one repository, or of one machine (Scope); its lines stay as they are.
	ReviewSetScope = "set_scope"
)

// memoryLinePattern reads a fact line "- yyyy-mm-dd: text" (the date is
// optional, for lines the user wrote in the editor).
var (
	memoryLinePattern = regexp.MustCompile(`^\s*[-*]\s+(?:(\d{4}-\d{2}-\d{2}):\s*)?(.*\S)\s*$`)
	leadingDate       = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}\s*:`)
)

// MemoryLine is one line of a memory topic that is not blank.
type MemoryLine struct {
	// Line is its number in the topic's text, from 1.
	Line int `json:"line"`
	// Date is the day the fact was written, "" for a line without one.
	Date string `json:"date,omitempty"`
	// Text is the line as written.
	Text string `json:"text"`
}

// ReviewTopic is a memory topic as the review reads it, at Version.
type ReviewTopic struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Version   int    `json:"version"`
	ChatID    int64  `json:"chat_id,omitempty"`
	Sensitive bool   `json:"sensitive"`
	MemoryScope
	UpdatedAt time.Time    `json:"updated_at"`
	Lines     []MemoryLine `json:"lines"`
	// LinesLeftOut counts the lines past the page's bound (a very long
	// topic alone on its page).
	LinesLeftOut int `json:"lines_left_out,omitempty"`
}

// MemoryReview is one page of the memory; NextOffset is 0 on the last.
type MemoryReview struct {
	MemorySettings
	Topics     []ReviewTopic `json:"topics"`
	NextOffset int           `json:"next_offset"`
}

// lineDate returns the date of a memory line, "" without one.
func lineDate(text string) string {
	if m := memoryLinePattern.FindStringSubmatch(text); m != nil {
		return m[1]
	}
	return ""
}

// topicLines are the lines of markdown that are not blank, numbered from 1.
func topicLines(markdown string) []MemoryLine {
	var out []MemoryLine
	for i, line := range strings.Split(markdown, "\n") {
		line = strings.TrimRight(line, " \t\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		out = append(out, MemoryLine{Line: i + 1, Date: lineDate(line), Text: line})
	}
	return out
}

// ReviewMemoryForAI returns one page of the memory topics v's AI may read,
// the oldest made first so pages stay put while the memory grows: the
// general topics, and those of chatID when it is set (as MemoryForAI), each
// with its version and every line numbered. With allScopes the topics of
// every repository and machine come too (what a machine syncing the memory
// reads); otherwise they are left out, as from MemoryForAI. A paused memory
// returns its settings and no topic.
func (s *Service) ReviewMemoryForAI(ctx context.Context, v Viewer, path AIPath, chatID int64, allScopes bool, offset, limit int) (MemoryReview, error) {
	if chatID < 0 {
		return MemoryReview{}, invalid("chat id must be positive")
	}
	if limit <= 0 {
		limit = ReviewPageDefault
	}
	if limit > ReviewPageMax {
		return MemoryReview{}, invalid("limit must be 1 to %d", ReviewPageMax)
	}
	if offset < 0 || offset > MaxReviewOffset {
		return MemoryReview{}, invalid("offset must be 0 to %d", MaxReviewOffset)
	}
	out := MemoryReview{Topics: []ReviewTopic{}}
	err := s.readForAI(ctx, v, path, func(tx pgx.Tx, sc scope) error {
		var err error
		if out.MemorySettings, err = readMemorySettings(ctx, tx, sc.viewer); err != nil || out.Paused {
			return err
		}
		// The chat filter runs in Go (chatOfTags), so the page is cut after it.
		rows, err := tx.Query(ctx, `SELECT `+documentColumns+`, COALESCE(lv.markdown, '') FROM kb.documents d
			JOIN kb.collections c ON c.id = d.collection_id AND c.owner_id = $2 AND c.purpose = '`+memoryPurpose+`'
			LEFT JOIN kb.versions lv ON lv.document_id = d.id
				AND lv.version = (SELECT max(v.version) FROM kb.versions v WHERE v.document_id = d.id)
			WHERE `+readable("d")+` AND d.owner_id = $2 AND `+aiVisible("d")+`
			ORDER BY d.created_at, d.id`, sc.args()...)
		if err != nil {
			return fmt.Errorf("kb: memory review: %w", err)
		}
		defer rows.Close()
		seen, chars := 0, 0
		for rows.Next() {
			var markdown string
			d, err := scanDocument(rowWithExtra{rows, &markdown})
			if err != nil {
				return fmt.Errorf("kb: memory review: %w", err)
			}
			tied := chatOfTags(d.Tags)
			scope := scopeOfTags(d.Tags)
			if (tied != 0 && tied != chatID) || (!allScopes && !scope.broad()) {
				continue
			}
			seen++
			if seen <= offset {
				continue
			}
			lines := topicLines(markdown)
			size := 0
			for _, l := range lines {
				size += utf8.RuneCountInString(l.Text)
			}
			if len(out.Topics) == limit || (len(out.Topics) > 0 && chars+size > reviewPageChars) {
				out.NextOffset = seen - 1
				break
			}
			t := ReviewTopic{ID: d.ID, Title: d.Title, Version: d.Version, ChatID: tied,
				Sensitive: containsFold(d.Tags, sensitiveTag), MemoryScope: scope, UpdatedAt: d.UpdatedAt, Lines: lines}
			if size > reviewPageChars {
				kept, n := 0, 0
				for _, l := range lines {
					if n+utf8.RuneCountInString(l.Text) > reviewPageChars && kept > 0 {
						break
					}
					n += utf8.RuneCountInString(l.Text)
					kept++
				}
				t.Lines, t.LinesLeftOut = lines[:kept], len(lines)-kept
				size = n
			}
			if t.Lines == nil {
				t.Lines = []MemoryLine{}
			}
			chars += size
			out.Topics = append(out.Topics, t)
		}
		return rows.Err()
	})
	return out, err
}

// LineRef names one line of a memory topic at a version, with its text as
// read: what a change cites as its evidence.
type LineRef struct {
	TopicID string `json:"topic_id"`
	Version int    `json:"version"`
	Line    int    `json:"line"`
	Text    string `json:"text"`
}

// ReviewChange is one change of a memory review, made only on the topic
// at Version with the title Topic and the lines Lines holding exactly
// Before (one text per line, as read).
type ReviewChange struct {
	Kind    string   `json:"kind"`
	TopicID string   `json:"topic_id"`
	Topic   string   `json:"topic"`
	Version int      `json:"version"`
	Lines   []int    `json:"lines,omitempty"`
	Before  []string `json:"before,omitempty"`
	// After is the fact a rewrite or a merge of lines leaves, without its
	// date (the server keeps the date).
	After string `json:"after,omitempty"`
	// SourceTopicID, SourceTopic and SourceVersion name the topic a merge
	// of topics empties.
	SourceTopicID string `json:"source_topic_id,omitempty"`
	SourceTopic   string `json:"source_topic,omitempty"`
	SourceVersion int    `json:"source_version,omitempty"`
	// Scope is the scope set_scope gives the topic (both fields "" for
	// every repository and machine); nil for every other kind.
	Scope *MemoryScope `json:"scope,omitempty"`
	// Reason says why, in a line; Evidence cites the lines it rests on.
	Reason   string    `json:"reason"`
	Evidence []LineRef `json:"evidence,omitempty"`
}

// ReviewApplied is what ApplyMemoryReview changed: the topics it wrote a
// version of, those it put in the trash, and the token that undoes the
// whole batch once, until UndoExpiresAt.
type ReviewApplied struct {
	Changes int        `json:"changes"`
	Written []Document `json:"written"`
	Trashed []Document `json:"trashed"`
	// UndoToken is only in the first answer, as Remembered.UndoToken.
	UndoToken     string    `json:"-"`
	UndoExpiresAt time.Time `json:"undo_expires_at"`
}

// check checks what a change says on its own, before anything is read.
func (c *ReviewChange) check(i int) error {
	at := func(format string, args ...any) error {
		return invalid("change %d: %s", i+1, fmt.Sprintf(format, args...))
	}
	id, ok := canonicalUUID(c.TopicID)
	if !ok {
		return at("topic_id must be a topic id")
	}
	c.TopicID = id
	c.Topic = strings.TrimSpace(c.Topic)
	if c.Topic == "" || c.Version <= 0 {
		return at("topic and version must be those the review read")
	}
	c.Reason = strings.Join(strings.Fields(c.Reason), " ")
	if c.Reason == "" || utf8.RuneCountInString(c.Reason) > maxReviewReason {
		return at("reason must be 1 to %d characters", maxReviewReason)
	}
	if len(c.Evidence) > MaxReviewEvidence {
		return at("at most %d evidence lines", MaxReviewEvidence)
	}
	for j := range c.Evidence {
		e := &c.Evidence[j]
		if e.TopicID, ok = canonicalUUID(e.TopicID); !ok || e.Version <= 0 || e.Line <= 0 || strings.TrimSpace(e.Text) == "" {
			return at("evidence %d must name a topic, its version, a line and its text", j+1)
		}
		e.Text = strings.TrimRight(e.Text, " \t\r")
	}
	lines := map[string]int{
		ReviewRemoveLine: -1, ReviewRewriteLine: 1, ReviewMergeLines: -2, ReviewMarkOutdated: 1, ReviewMergeTopics: 0, ReviewSetScope: 0,
	}
	want, known := lines[c.Kind]
	if !known {
		return at("kind must be remove_line, rewrite_line, merge_lines, mark_outdated, merge_topics or set_scope")
	}
	switch {
	case want == 0 && len(c.Lines) != 0:
		return at("%s names no lines", c.Kind)
	case want > 0 && len(c.Lines) != want:
		return at("%s names exactly one line", c.Kind)
	case want == -1 && len(c.Lines) == 0:
		return at("name the lines to remove")
	case want == -2 && len(c.Lines) < 2:
		return at("a merge of lines names at least two lines")
	case len(c.Lines) > MaxReviewLines:
		return at("at most %d lines", MaxReviewLines)
	}
	if len(c.Before) != len(c.Lines) {
		return at("before must hold the text of each line, in the order of lines")
	}
	seen := map[int]bool{}
	for j, n := range c.Lines {
		if n <= 0 || seen[n] {
			return at("lines must be distinct line numbers from 1")
		}
		seen[n] = true
		c.Before[j] = strings.TrimRight(c.Before[j], " \t\r")
	}
	for _, e := range c.Evidence {
		if e.TopicID == c.TopicID && seen[e.Line] {
			return at("a line is not evidence for a change of itself")
		}
	}
	switch c.Kind {
	case ReviewRemoveLine, ReviewMarkOutdated:
		// No conclusion without evidence: what stays, or what came later.
		if len(c.Evidence) == 0 {
			return at("%s needs evidence: the line that stays or the later line that replaces it", c.Kind)
		}
	}
	switch c.Kind {
	case ReviewRewriteLine, ReviewMergeLines:
		// The user approved this exact text on their device: it is written
		// as sent or refused, never reshaped into something they did not see.
		if !utf8.ValidString(c.After) || c.After != strings.Join(strings.Fields(c.After), " ") || strings.IndexFunc(c.After, isFormatChar) >= 0 {
			return at("after must be one line with single spaces and no invisible characters")
		}
		if c.After == "" || utf8.RuneCountInString(c.After) > MaxFactChars {
			return at("after must be the fact, 1 to %d characters", MaxFactChars)
		}
		if leadingDate.MatchString(c.After) {
			return at("after is the fact without its date; the date is kept")
		}
		if err := refuseSecrets(c.After); err != nil {
			return err
		}
		if holdsNeverKeptNumber(c.After) {
			return ErrNeverKept
		}
	default:
		if strings.TrimSpace(c.After) != "" {
			return at("%s takes no after", c.Kind)
		}
		c.After = ""
	}
	if c.Kind == ReviewMergeTopics {
		if c.SourceTopicID, ok = canonicalUUID(c.SourceTopicID); !ok || c.SourceTopicID == c.TopicID {
			return at("source_topic_id must be another topic")
		}
		c.SourceTopic = strings.TrimSpace(c.SourceTopic)
		if c.SourceTopic == "" || c.SourceVersion <= 0 {
			return at("source_topic and source_version must be those the review read")
		}
	} else if c.SourceTopicID != "" || c.SourceTopic != "" || c.SourceVersion != 0 {
		return at("only a merge of topics names a source topic")
	}
	if c.Kind == ReviewSetScope {
		if c.Scope == nil {
			return at("set_scope names the scope (repo and machine, both empty for everywhere)")
		}
		if err := c.Scope.validate(); err != nil {
			return at("%v", err)
		}
	} else if c.Scope != nil {
		return at("only set_scope names a scope")
	}
	return nil
}

// reviewTopic is a topic a batch names, locked, with its lines.
type reviewTopic struct {
	doc   Document
	lines []string // the text split at "\n", right-trimmed
	// changed: one of its own lines changes (not only lines added to it).
	changed bool
	edits   map[int]*string // line number → new text, nil to remove
	source  bool            // it is merged into another and goes to the trash
	target  []string        // the topics merged into it, in order
	scope   *MemoryScope    // the scope set_scope gives it; nil to keep it
}

func (t *reviewTopic) line(n int) (string, bool) {
	if n <= 0 || n > len(t.lines) || strings.TrimSpace(t.lines[n-1]) == "" {
		return "", false
	}
	return t.lines[n-1], true
}

// text is the topic's text after its own edits, without its merges.
func (t *reviewTopic) text() string {
	var out []string
	for i, line := range t.lines {
		if e, ok := t.edits[i+1]; ok {
			if e == nil {
				continue
			}
			line = *e
		}
		out = append(out, line)
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

// isFormatChar reports an invisible format character (Unicode Cf: bidi
// controls, zero-width characters), which could show one text on the
// approval card and keep another in the memory.
func isFormatChar(r rune) bool { return unicode.Is(unicode.Cf, r) }

// datedLine is the memory line of fact on date ("" for none).
func datedLine(date, fact string) string {
	if date == "" {
		return "- " + fact
	}
	return "- " + date + ": " + fact
}

// outdatedNote is what a line marked as outdated gets after it, in the
// topic's language.
func outdatedNote(lang, date string) string {
	if lang == "en" {
		return " (possibly outdated: see the entry of " + date + ")"
	}
	return " (có thể đã cũ: xem mục ngày " + date + ")"
}

// ApplyMemoryReview makes the changes of a memory review the user approved,
// all in one transaction, or none: every topic a change names or cites
// must be v's memory topic AI may read, not shared, at the version, with
// the title and the lines the change says (ErrMemoryChanged otherwise). A
// line is changed by one change at most, and no change removes a line
// another cites as evidence. A paused memory is refused, and so is a fact
// holding a secret or a never-kept number. Topics whose lines change get a
// new version (logged as EventMemoryUndo, so a restored copy with the
// older text is hidden from AI); the topics merged into others and those
// left empty go to the trash (EventTrash). One undo token takes the whole
// batch back once within 24 hours (UndoMemory).
//
// With an operation id the result is kept to answer a retry, without its
// undo token.
func (s *Service) ApplyMemoryReview(ctx context.Context, v Viewer, changes []ReviewChange, opID string) (ReviewApplied, error) {
	if len(changes) == 0 || len(changes) > MaxReviewChanges {
		return ReviewApplied{}, invalid("a batch holds 1 to %d changes", MaxReviewChanges)
	}
	for i := range changes {
		if err := changes[i].check(i); err != nil {
			return ReviewApplied{}, err
		}
	}
	return writeOnceLogged(ctx, s, v, opID, "memory_review", changes, func(tx pgx.Tx, rec *recorder) (ReviewApplied, error) {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('kb:memory:' || $1::bigint, 0))`, v.UserID); err != nil {
			return ReviewApplied{}, fmt.Errorf("kb: memory lock: %w", err)
		}
		settings, err := readMemorySettings(ctx, tx, v.UserID)
		if err != nil {
			return ReviewApplied{}, err
		}
		if settings.Paused {
			return ReviewApplied{}, ErrMemoryPaused
		}
		topics, err := s.lockReviewTopics(ctx, tx, v, changes)
		if err != nil {
			return ReviewApplied{}, err
		}
		if err := planReview(changes, topics); err != nil {
			return ReviewApplied{}, err
		}
		return s.writeReview(ctx, tx, v, rec, topics, len(changes))
	})
}

// lockReviewTopics locks every topic the changes name or cite, in the order
// of their ids, and checks each against what the review read.
func (s *Service) lockReviewTopics(ctx context.Context, tx pgx.Tx, v Viewer, changes []ReviewChange) (map[string]*reviewTopic, error) {
	type named struct {
		version int
		title   string // "" for a topic only cited
		changed bool
	}
	want := map[string]*named{}
	name := func(id string, version int, title string, changed bool) error {
		n, ok := want[id]
		if !ok {
			want[id] = &named{version: version, title: title, changed: changed}
			return nil
		}
		if n.version != version || (title != "" && n.title != "" && n.title != title) {
			return invalid("topic %s is named at two versions or titles", id)
		}
		if n.title == "" {
			n.title = title
		}
		n.changed = n.changed || changed
		return nil
	}
	for _, c := range changes {
		if err := name(c.TopicID, c.Version, c.Topic, true); err != nil {
			return nil, err
		}
		if c.Kind == ReviewMergeTopics {
			if err := name(c.SourceTopicID, c.SourceVersion, c.SourceTopic, true); err != nil {
				return nil, err
			}
		}
		for _, e := range c.Evidence {
			if err := name(e.TopicID, e.Version, "", false); err != nil {
				return nil, err
			}
		}
	}
	ids := make([]string, 0, len(want))
	for id := range want {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	var memory string
	if err := tx.QueryRow(ctx, `SELECT coalesce((SELECT id::text FROM kb.collections WHERE owner_id = $1 AND purpose = '`+memoryPurpose+`'), '')`,
		v.UserID).Scan(&memory); err != nil {
		return nil, fmt.Errorf("kb: memory collection: %w", err)
	}
	out := make(map[string]*reviewTopic, len(ids))
	for _, id := range ids {
		n := want[id]
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if errors.Is(err, ErrNotFound) || errors.Is(err, ErrForbidden) {
			return nil, ErrMemoryChanged
		}
		if err != nil {
			return nil, err
		}
		// Hidden from AI, withheld, missing or not a memory topic: all the
		// same answer, so the refusal tells nothing of what the id is.
		if err := s.aiTouchable(ctx, tx, d.ID); errors.Is(err, ErrNotFound) {
			return nil, ErrMemoryChanged
		} else if err != nil {
			return nil, err
		}
		if memory == "" || d.CollectionID != memory {
			return nil, ErrMemoryChanged
		}
		if n.changed {
			if err := s.aiEditable(ctx, tx, d); errors.Is(err, ErrNotFound) {
				return nil, ErrMemoryChanged
			} else if err != nil {
				return nil, err
			}
		}
		if d.Version != n.version || (n.title != "" && d.Title != n.title) {
			return nil, ErrMemoryChanged
		}
		var markdown *string
		if err := tx.QueryRow(ctx, `SELECT markdown FROM kb.versions WHERE document_id = $1 AND version = $2`, d.ID, d.Version).Scan(&markdown); err != nil {
			return nil, fmt.Errorf("kb: read topic: %w", err)
		}
		t := &reviewTopic{doc: d, edits: map[int]*string{}}
		if markdown != nil {
			for line := range strings.SplitSeq(*markdown, "\n") {
				t.lines = append(t.lines, strings.TrimRight(line, " \t\r"))
			}
		}
		out[id] = t
	}
	return out, nil
}

// planReview checks the changes against the locked topics and records on
// them what each change does; nothing is written.
func planReview(changes []ReviewChange, topics map[string]*reviewTopic) error {
	at := func(i int, format string, args ...any) error {
		return invalid("change %d: %s", i+1, fmt.Sprintf(format, args...))
	}
	removed := map[string]map[int]bool{}
	for i, c := range changes {
		t := topics[c.TopicID]
		for j, n := range c.Lines {
			line, ok := t.line(n)
			if !ok || line != c.Before[j] {
				return ErrMemoryChanged
			}
			if _, taken := t.edits[n]; taken {
				return at(i, "line %d of «%s» is changed by another change", n, t.doc.Title)
			}
			t.edits[n] = nil
		}
		for _, e := range c.Evidence {
			line, ok := topics[e.TopicID].line(e.Line)
			if !ok || line != e.Text {
				return ErrMemoryChanged
			}
		}
		set := func(n int, text string) { t.edits[n] = &text }
		switch c.Kind {
		case ReviewRemoveLine:
			t.changed = true
			for _, n := range c.Lines {
				if removed[c.TopicID] == nil {
					removed[c.TopicID] = map[int]bool{}
				}
				removed[c.TopicID][n] = true
			}
		case ReviewRewriteLine:
			t.changed = true
			set(c.Lines[0], datedLine(lineDate(c.Before[0]), c.After))
		case ReviewMergeLines:
			t.changed = true
			first, newest := slices.Min(c.Lines), ""
			for j, n := range c.Lines {
				newest = max(newest, lineDate(c.Before[j]))
				if n != first {
					if removed[c.TopicID] == nil {
						removed[c.TopicID] = map[int]bool{}
					}
					removed[c.TopicID][n] = true
				}
			}
			set(first, datedLine(newest, c.After))
		case ReviewMarkOutdated:
			// Outdated only by a later dated line: the evidence must say so.
			date, later := lineDate(c.Before[0]), ""
			for _, e := range c.Evidence {
				later = max(later, lineDate(e.Text))
			}
			if date == "" || later <= date {
				return at(i, "an outdated line must be dated, and its evidence a line dated later")
			}
			// A line already marked by that later line stays as it is: marking it again would
			// only repeat the note.
			if note := outdatedNote(t.doc.Lang, later); !strings.Contains(c.Before[0], note) {
				t.changed = true
				set(c.Lines[0], c.Before[0]+note)
			}
		case ReviewMergeTopics:
			src := topics[c.SourceTopicID]
			if src.source || t.source || len(src.target) > 0 {
				return at(i, "a topic is merged once, and a merged topic takes no other")
			}
			if chatOfTags(src.doc.Tags) != chatOfTags(t.doc.Tags) {
				return at(i, "the two topics belong to different chats")
			}
			if scopeOfTags(src.doc.Tags) != scopeOfTags(t.doc.Tags) || src.scope != nil || t.scope != nil {
				return at(i, "only topics of the same repository and machine are merged; set the scope in another batch")
			}
			if containsFold(src.doc.Tags, sensitiveTag) != containsFold(t.doc.Tags, sensitiveTag) {
				return at(i, "only topics both sensitive or both not are merged")
			}
			src.source = true
			t.target = append(t.target, c.SourceTopicID)
		case ReviewSetScope:
			if t.scope != nil || t.source || len(t.target) > 0 {
				return at(i, "a topic takes one scope, and not in a batch that merges it")
			}
			if chatOfTags(t.doc.Tags) != 0 && !c.Scope.broad() {
				return at(i, "a topic of one chat has no repo or machine")
			}
			sc := *c.Scope
			t.scope = &sc
		}
	}
	// What stays as evidence must stay.
	for _, c := range changes {
		for _, e := range c.Evidence {
			if removed[e.TopicID][e.Line] {
				return invalid("a line cited as evidence is removed by the same batch")
			}
		}
	}
	return nil
}

// writeReview writes what planReview decided and the batch's undo.
func (s *Service) writeReview(ctx context.Context, tx pgx.Tx, v Viewer, rec *recorder, topics map[string]*reviewTopic, changes int) (ReviewApplied, error) {
	type undo struct {
		doc               string
		action            string
		previous, written int
	}
	var undos []undo
	out := ReviewApplied{Changes: changes, Written: []Document{}, Trashed: []Document{}}
	ids := make([]string, 0, len(topics))
	for id := range topics {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	var trash []string
	written := map[string]bool{}
	var scoped []string
	for _, id := range ids {
		if t := topics[id]; t.scope != nil && !t.source {
			if err := s.setTopicScope(ctx, tx, t.doc, *t.scope); err != nil {
				return ReviewApplied{}, err
			}
			scoped = append(scoped, id)
		}
	}
	for _, id := range ids {
		t := topics[id]
		if t.source || (!t.changed && len(t.target) == 0) {
			continue
		}
		text := t.text()
		for _, src := range t.target {
			if more := topics[src].text(); more != "" {
				text = strings.TrimSpace(text + "\n" + more)
			}
		}
		if text == "" {
			// Every line went: the topic goes to the trash as it was.
			t.source = true
			continue
		}
		if err := checkMarkdown(text); err != nil {
			return ReviewApplied{}, invalid("«%s» would be too long after the merge", t.doc.Title)
		}
		after, err := s.newVersion(ctx, tx, v, t.doc, t.doc.Version, t.doc.Title, text, viaAI, "", 0)
		if err != nil {
			return ReviewApplied{}, err
		}
		if after.Version == t.doc.Version {
			continue
		}
		if t.changed {
			// Something AI read is taken out (or rewritten): a restored
			// copy with the older text is hidden from AI on replay.
			rec.record(Event{Kind: EventMemoryUndo, Doc: id, Version: after.Version, At: s.now().Unix()})
		}
		undos = append(undos, undo{doc: id, action: "review", previous: t.doc.Version, written: after.Version})
		out.Written = append(out.Written, after)
		written[id] = true
	}
	// A topic whose scope alone changed is written too (its tags, not a
	// version; the batch's undo leaves its scope as set).
	for _, id := range scoped {
		if written[id] {
			continue
		}
		d, err := s.reload(ctx, tx, id)
		if err != nil {
			return ReviewApplied{}, err
		}
		out.Written = append(out.Written, d)
	}
	for _, id := range ids {
		if t := topics[id]; t.source {
			trash = append(trash, id)
			undos = append(undos, undo{doc: id, action: "review-trash", previous: t.doc.Version, written: t.doc.Version})
		}
	}
	if len(trash) > 0 {
		if err := s.moveToTrash(ctx, tx, rec, trash); err != nil {
			return ReviewApplied{}, err
		}
		for _, id := range trash {
			d, err := s.reload(ctx, tx, id)
			if err != nil {
				return ReviewApplied{}, err
			}
			out.Trashed = append(out.Trashed, d)
		}
	}
	if len(undos) == 0 {
		return out, nil
	}
	token, err := newUndoToken()
	if err != nil {
		return ReviewApplied{}, err
	}
	now := s.now()
	out.UndoToken, out.UndoExpiresAt = token, now.Add(MemoryUndoTTL)
	// One row per topic, all under the batch's hash; each row's own key is
	// derived from the token and the topic, so no row answers the token
	// alone as a single remember's undo would.
	// batch_size lets the undo tell a whole batch from one whose topic was
	// deleted for good since (its row went with it).
	for _, u := range undos {
		if _, err := tx.Exec(ctx, `INSERT INTO kb.memory_undos (token_hash, batch_hash, batch_size, user_id, document_id, action, previous_version, written_version, line, expires_at, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '', $9, $10)`,
			undoTokenHash(token+":"+u.doc), undoTokenHash(token), len(undos), v.UserID, u.doc, u.action, u.previous, u.written, out.UndoExpiresAt, now); err != nil {
			return ReviewApplied{}, fmt.Errorf("kb: memory undo: %w", err)
		}
	}
	return out, nil
}

// undoReview takes back the batch of memory changes whose undo rows carry
// batch (the token's hash), all of it or nothing: every topic it wrote must
// still be at the version it wrote and every topic it put in the trash
// still there, none deleted for good (ErrUndoStale otherwise). Found false when no row carries
// batch.
func (s *Service) undoReview(ctx context.Context, tx pgx.Tx, v Viewer, batch string) (UndoResult, bool, error) {
	rows, err := tx.Query(ctx, `SELECT document_id::text, action, previous_version, written_version, expires_at, used_at, batch_size
		FROM kb.memory_undos WHERE batch_hash = $1 AND user_id = $2 ORDER BY document_id FOR UPDATE`, batch, v.UserID)
	if err != nil {
		return UndoResult{}, false, fmt.Errorf("kb: memory undo: %w", err)
	}
	type row struct {
		doc, action       string
		previous, written int
		expires           time.Time
		used              *time.Time
		size              int
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		var previous *int
		err := r.Scan(&x.doc, &x.action, &previous, &x.written, &x.expires, &x.used, &x.size)
		if previous != nil {
			x.previous = *previous
		}
		return x, err
	})
	if err != nil {
		return UndoResult{}, false, fmt.Errorf("kb: memory undo: %w", err)
	}
	if len(list) == 0 {
		return UndoResult{}, false, nil
	}
	now := s.now()
	for _, x := range list {
		switch {
		case x.used != nil:
			return UndoResult{}, true, ErrUndoUsed
		case !now.Before(x.expires):
			return UndoResult{}, true, ErrUndoExpired
		case x.size != len(list):
			// A topic of the batch was deleted for good: only all of it
			// goes back, so none of it does.
			return UndoResult{}, true, ErrUndoStale
		}
	}
	docs := make([]Document, len(list))
	for i, x := range list {
		want := notTrashed
		if x.action == "review-trash" {
			want = trashed
		}
		d, err := s.ownDocument(ctx, tx, v, x.doc, want)
		if errors.Is(err, ErrNotFound) {
			return UndoResult{}, true, ErrUndoStale
		}
		if err != nil {
			return UndoResult{}, true, err
		}
		if d.Version != x.written {
			return UndoResult{}, true, ErrUndoStale
		}
		docs[i] = d
	}
	res := UndoResult{}
	for i, x := range list {
		d := docs[i]
		if res.DocumentID == "" {
			res.DocumentID = d.ID
		}
		if x.action == "review-trash" {
			if _, err := tx.Exec(ctx, `UPDATE kb.documents SET deleted_at = NULL WHERE id = $1`, d.ID); err != nil {
				return UndoResult{}, true, fmt.Errorf("kb: memory undo: %w", err)
			}
			continue
		}
		var markdown *string
		var title string
		if err := tx.QueryRow(ctx, `SELECT markdown, title FROM kb.versions WHERE document_id = $1 AND version = $2`, d.ID, x.previous).
			Scan(&markdown, &title); err != nil {
			return UndoResult{}, true, fmt.Errorf("kb: memory undo: %w", err)
		}
		if markdown == nil {
			return UndoResult{}, true, ErrUndoStale
		}
		if title == "" {
			title = d.Title
		}
		if _, err := s.newVersion(ctx, tx, v, d, d.Version, title, *markdown, "restore", "", x.previous); err != nil {
			return UndoResult{}, true, err
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE kb.memory_undos SET used_at = $2 WHERE batch_hash = $1`, batch, now); err != nil {
		return UndoResult{}, true, fmt.Errorf("kb: memory undo: %w", err)
	}
	return res, true, nil
}
