package namemarks

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
)

// The texts of an analysis result, by how they may name people. Anything
// else in a result (numbers, fields a newer machine adds, what the owner
// pasted) is never read or changed.
var (
	// markedFields are read by the owner only: they hold marks.
	markedFields = fields("asker.summary", "intent.need", "intent.subtext", "context.summary", "context.dm", "context.groups",
		"facts.*.text", "open_items.*.text", "repo_prompt.why")
	// sentFields are sent to others as they are, so a mark there refuses the
	// result.
	sentFields = fields("drafts.*.text", "drafts.*.tone", "repo_prompt.project", "repo_prompt.prompt")
	// plainFields are shown as they are.
	plainFields = fields("asker.name", "asker.role", "asker.projects.*", "missing_sources.*", "facts.*.source", "facts.*.ref")
	linkFields  = fields("facts.*.url")
)

// ErrMarkSent: a text that is sent to others as it is holds a mark.
var ErrMarkSent = errors.New("namemarks: a draft or a repository prompt holds a name mark")

// fields splits paths; "*" stands for each entry of a list.
func fields(paths ...string) [][]string {
	out := make([][]string, len(paths))
	for i, p := range paths {
		out[i] = strings.Split(p, ".")
	}
	return out
}

// ResultIDs lists the people marked in a stored result, each once.
func ResultIDs(result []byte) ([]int64, error) {
	var texts strings.Builder
	_, err := editAll(result, markedFields, func(s string) (string, bool) {
		texts.WriteString(s + "\n")
		return s, true
	})
	return IDs(texts.String()), err
}

// ShowResult puts the names into a stored result.
func ShowResult(result []byte, name func(id int64) string) ([]byte, error) {
	return editAll(result, markedFields, func(s string) (string, bool) { return Show(s, name), true })
}

// StoreResult turns a result of the run into the one to keep; ErrMarkSent
// when a text that is sent as it is holds a mark of the run.
func (r Run) StoreResult(result []byte) ([]byte, error) {
	sent := false
	if _, err := editAll(result, sentFields, func(s string) (string, bool) {
		sent = sent || r.Marked(s)
		return s, true
	}); err != nil {
		return nil, err
	}
	if sent {
		return nil, ErrMarkSent
	}
	for _, step := range []struct {
		paths [][]string
		edit  func(string) (string, bool)
	}{
		{markedFields, func(s string) (string, bool) { return r.Store(s), true }},
		{plainFields, func(s string) (string, bool) { return r.Plain(s), true }},
		{linkFields, func(s string) (string, bool) { return s, !r.Marked(s) }},
	} {
		var err error
		if result, err = editAll(result, step.paths, step.edit); err != nil {
			return nil, err
		}
	}
	return result, nil
}

// editAll applies edit to the texts at paths of a JSON value. A text edit
// leaves as it was keeps its bytes, and one it returns false for is removed
// from its object.
func editAll(value []byte, paths [][]string, edit func(string) (string, bool)) ([]byte, error) {
	for _, path := range paths {
		next, keep, err := editAt(value, path, edit)
		if err != nil {
			return nil, err
		}
		if keep {
			value = next
		}
	}
	return value, nil
}

// editAt is editAll for one path. A value of another kind than the path
// asks for, or none, is left alone.
func editAt(value json.RawMessage, path []string, edit func(string) (string, bool)) (json.RawMessage, bool, error) {
	value = bytes.TrimSpace(value)
	if len(value) == 0 {
		return value, true, nil
	}
	switch {
	case len(path) == 0 && value[0] == '"':
		var s string
		if err := json.Unmarshal(value, &s); err != nil {
			return nil, false, err
		}
		next, keep := edit(s)
		if next == s || !keep {
			return value, keep, nil
		}
		out, err := encode(next)
		return out, true, err
	case len(path) > 0 && path[0] == "*" && value[0] == '[':
		var list []json.RawMessage
		if err := json.Unmarshal(value, &list); err != nil {
			return nil, false, err
		}
		changed := false
		for i, entry := range list {
			next, keep, err := editAt(entry, path[1:], edit)
			if err != nil {
				return nil, false, err
			}
			if keep && !bytes.Equal(next, entry) {
				list[i], changed = next, true
			}
		}
		if !changed {
			return value, true, nil
		}
		out, err := encode(list)
		return out, true, err
	case len(path) > 0 && path[0] != "*" && value[0] == '{':
		var object map[string]json.RawMessage
		if err := json.Unmarshal(value, &object); err != nil {
			return nil, false, err
		}
		entry, ok := object[path[0]]
		if !ok {
			return value, true, nil
		}
		next, keep, err := editAt(entry, path[1:], edit)
		if err != nil {
			return nil, false, err
		}
		switch {
		case !keep:
			delete(object, path[0])
		case bytes.Equal(next, entry):
			return value, true, nil
		default:
			object[path[0]] = next
		}
		out, err := encode(object)
		return out, true, err
	}
	return value, true, nil
}

// encode is v as JSON, with "<", ">" and "&" as they are.
func encode(v any) (json.RawMessage, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSpace(b.Bytes()), nil
}
