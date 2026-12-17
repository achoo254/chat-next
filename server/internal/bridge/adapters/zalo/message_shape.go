package zalo

import (
	"encoding/json"
	"slices"
	"strings"
)

// Bounds of paramPaths: deep enough for a card's item inside a bubble, short
// enough for one log line.
const (
	shapeDepthMax = 4
	shapePathsMax = 60
)

// paramPaths describes the params of a message's content below their first
// level, without anything they say: each field as its path and the kind of its
// value, such as "item.bankName:str". A string holding JSON is read as what it
// holds (its path ends in "~"), an array as its first element ("[]"). A name
// that could carry a value, such as a number, is left out with what is under it.
func paramPaths(content json.RawMessage) []string {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(unquoted(content), &obj); err != nil {
		return nil
	}
	var paths []string
	walkShape(unquoted(obj["params"]), "", 0, &paths)
	slices.Sort(paths)
	return paths
}

func walkShape(raw json.RawMessage, path string, depth int, paths *[]string) {
	if depth > shapeDepthMax || len(*paths) >= shapePathsMax {
		return
	}
	var obj map[string]json.RawMessage
	if json.Unmarshal(raw, &obj) == nil && obj != nil {
		for _, k := range fieldNames(obj) {
			if len(*paths) >= shapePathsMax {
				return
			}
			p := k
			if path != "" {
				p = path + "." + k
			}
			kind, inner := valueKind(obj[k])
			*paths = append(*paths, p+":"+kind)
			if inner != nil {
				walkShape(inner, p+suffixOf(kind), depth+1, paths)
			}
		}
		return
	}
	var arr []json.RawMessage
	if json.Unmarshal(raw, &arr) == nil && len(arr) > 0 {
		kind, inner := valueKind(arr[0])
		if inner != nil {
			walkShape(inner, path+suffixOf(kind), depth+1, paths)
		}
	}
}

// suffixOf marks a path whose value is read further: "[]" for an array, "~" for
// JSON inside a string, nothing for an object.
func suffixOf(kind string) string {
	switch kind {
	case "arr":
		return "[]"
	case "json":
		return "~"
	}
	return ""
}

// valueKind is the kind of a JSON value and, for one that has fields or
// elements to read, the value to read them from.
func valueKind(raw json.RawMessage) (string, json.RawMessage) {
	s := strings.TrimSpace(string(raw))
	switch {
	case s == "":
		return "none", nil
	case s[0] == '{':
		return "obj", raw
	case s[0] == '[':
		var arr []json.RawMessage
		if json.Unmarshal(raw, &arr) == nil && len(arr) > 0 {
			return "arr", arr[0]
		}
		return "arr", nil
	case s[0] == '"':
		var str string
		if json.Unmarshal(raw, &str) == nil {
			if t := strings.TrimSpace(str); t != "" && (t[0] == '{' || t[0] == '[') && json.Valid([]byte(t)) {
				return "json", json.RawMessage(t)
			}
		}
		return "str", nil
	case s == "true" || s == "false":
		return "bool", nil
	case s == "null":
		return "null", nil
	}
	return "num", nil
}
