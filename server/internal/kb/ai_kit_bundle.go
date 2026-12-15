package kb

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// The files of an AI kit plugin version and their bundle: a tar.gz the
// server builds itself, the same bytes for the same files (sorted paths, a
// fixed time, no owner), so a bundle's sha256 says whether two versions hold
// the same plugin.

// Bounds of one plugin version.
const (
	MaxAIKitFiles = 300
	// MaxAIKitBundleBytes bounds the compressed bundle.
	MaxAIKitBundleBytes = 2 << 20
	// MaxAIKitUnpackedBytes bounds the files' total size before compression,
	// so reading a bundle back never unpacks more than this.
	MaxAIKitUnpackedBytes = 16 << 20
	maxAIKitPathBytes     = 512
)

// aiKitManifest is where Claude Code reads a plugin's name and version.
const aiKitManifest = ".claude-plugin/plugin.json"

// aiKitBundleTime is the time of every entry, so a bundle depends only on
// its files.
var aiKitBundleTime = time.Unix(0, 0).UTC()

var semverPattern = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$`)

// AIKitFile is one file of a plugin version.
type AIKitFile struct {
	// Path is relative to the plugin's root, with / between parts.
	Path    string `json:"path"`
	Content []byte `json:"content"`
	// Executable marks a script the plugin runs (mode 0755).
	Executable bool `json:"executable,omitempty"`
}

// cleanAIKitPath reports a path that stays inside the plugin's folder on
// every system: relative, / only, no empty, . or .. part, printable.
func cleanAIKitPath(p string) bool {
	if p == "" || len(p) > maxAIKitPathBytes || !utf8.ValidString(p) || strings.HasPrefix(p, "/") ||
		strings.ContainsRune(p, '\\') || strings.ContainsRune(p, ':') || path.Clean(p) != p {
		return false
	}
	for part := range strings.SplitSeq(p, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return !strings.ContainsFunc(p, func(r rune) bool { return !unicode.IsPrint(r) })
}

// checkAIKitFiles checks the files of plugin name and returns its manifest
// description. Every text file is scanned for secrets; a binary file is
// kept as it is, within the bounds.
func checkAIKitFiles(name string, files []AIKitFile) (string, error) {
	if len(files) == 0 || len(files) > MaxAIKitFiles {
		return "", invalid("a plugin has 1 to %d files", MaxAIKitFiles)
	}
	seen := make(map[string]bool, len(files))
	total := 0
	var manifest []byte
	for _, f := range files {
		if !cleanAIKitPath(f.Path) {
			return "", invalid("file path %q must be relative, with / between parts, no empty, . or .. part, at most %d bytes", f.Path, maxAIKitPathBytes)
		}
		// Two paths that differ only in case are one file on macOS and Windows.
		key := strings.ToLower(f.Path)
		if seen[key] {
			return "", invalid("file path %q is given twice", f.Path)
		}
		seen[key] = true
		total += len(f.Content)
		if total > MaxAIKitUnpackedBytes {
			return "", invalid("a plugin's files are at most %d bytes before compression", MaxAIKitUnpackedBytes)
		}
		if utf8.Valid(f.Content) {
			if err := refuseSecrets(string(f.Content)); err != nil {
				return "", fmt.Errorf("%s: %w", f.Path, err)
			}
		}
		if f.Path == aiKitManifest {
			manifest = f.Content
		}
	}
	for p := range seen {
		// A file cannot also be a folder of another one.
		for dir := path.Dir(p); dir != "."; dir = path.Dir(dir) {
			if seen[dir] {
				return "", invalid("file path %q is also a folder", dir)
			}
		}
	}
	if manifest == nil {
		return "", invalid("a plugin needs %s", aiKitManifest)
	}
	var m struct {
		Name        string `json:"name"`
		Description string `json:"description"`
	}
	if err := json.Unmarshal(manifest, &m); err != nil {
		return "", invalid("%s must be a JSON object: %v", aiKitManifest, err)
	}
	if m.Name != name {
		return "", invalid("the name in %s (%q) must be the plugin's name %q", aiKitManifest, m.Name, name)
	}
	if utf8.RuneCountInString(m.Description) > 1000 {
		return "", invalid("the description in %s is at most 1000 characters", aiKitManifest)
	}
	return m.Description, nil
}

// packAIKit builds the bundle of files: a gzip-compressed tar, by path.
func packAIKit(files []AIKitFile) ([]byte, error) {
	sorted := slices.Clone(files)
	slices.SortFunc(sorted, func(a, b AIKitFile) int { return strings.Compare(a.Path, b.Path) })
	var buf bytes.Buffer
	zw, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		return nil, fmt.Errorf("kb: ai kit bundle: %w", err)
	}
	tw := tar.NewWriter(zw)
	for _, f := range sorted {
		mode := int64(0o644)
		if f.Executable {
			mode = 0o755
		}
		hdr := &tar.Header{Typeflag: tar.TypeReg, Name: f.Path, Mode: mode, Size: int64(len(f.Content)), ModTime: aiKitBundleTime, Format: tar.FormatPAX}
		if err := tw.WriteHeader(hdr); err != nil {
			return nil, fmt.Errorf("kb: ai kit bundle: %w", err)
		}
		if _, err := tw.Write(f.Content); err != nil {
			return nil, fmt.Errorf("kb: ai kit bundle: %w", err)
		}
	}
	if err := tw.Close(); err != nil {
		return nil, fmt.Errorf("kb: ai kit bundle: %w", err)
	}
	if err := zw.Close(); err != nil {
		return nil, fmt.Errorf("kb: ai kit bundle: %w", err)
	}
	return buf.Bytes(), nil
}

// unpackAIKit reads the files of a bundle packAIKit built, in its order.
func unpackAIKit(bundle []byte) ([]AIKitFile, error) {
	zr, err := gzip.NewReader(bytes.NewReader(bundle))
	if err != nil {
		return nil, fmt.Errorf("kb: ai kit bundle: %w", err)
	}
	tr := tar.NewReader(io.LimitReader(zr, MaxAIKitUnpackedBytes+(MaxAIKitFiles+2)*2048))
	var files []AIKitFile
	total := int64(0)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("kb: ai kit bundle: %w", err)
		}
		if hdr.Typeflag != tar.TypeReg || len(files) >= MaxAIKitFiles || hdr.Size < 0 {
			return nil, errors.New("kb: ai kit bundle: unexpected entry")
		}
		total += hdr.Size
		if total > MaxAIKitUnpackedBytes {
			return nil, errors.New("kb: ai kit bundle: too large")
		}
		content, err := io.ReadAll(tr)
		if err != nil {
			return nil, fmt.Errorf("kb: ai kit bundle: %w", err)
		}
		files = append(files, AIKitFile{Path: hdr.Name, Content: content, Executable: hdr.Mode&0o111 != 0})
	}
	return files, nil
}

// bundleSum is the hex sha256 of a bundle.
func bundleSum(bundle []byte) string {
	sum := sha256.Sum256(bundle)
	return hex.EncodeToString(sum[:])
}

// withManifestVersion returns files with the version field of the
// manifest set to version, its other fields kept in their order.
func withManifestVersion(files []AIKitFile, version string) ([]AIKitFile, error) {
	out := slices.Clone(files)
	for i, f := range out {
		if f.Path != aiKitManifest {
			continue
		}
		content, err := setJSONField(f.Content, "version", version)
		if err != nil {
			return nil, err
		}
		out[i].Content = content
		return out, nil
	}
	return nil, fmt.Errorf("kb: ai kit bundle: no %s", aiKitManifest)
}

// setJSONField sets key of the JSON object raw to the string value,
// keeping the other members and their order; a new key goes last. The
// result is indented by two spaces and ends in a newline.
func setJSONField(raw []byte, key, value string) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return nil, fmt.Errorf("kb: ai kit manifest: not a JSON object")
	}
	var buf bytes.Buffer
	buf.WriteByte('{')
	set := false
	n := 0
	member := func(k string, v []byte) error {
		keyJSON, err := json.Marshal(k)
		if err != nil {
			return fmt.Errorf("kb: ai kit manifest: %w", err)
		}
		if n > 0 {
			buf.WriteByte(',')
		}
		n++
		buf.Write(keyJSON)
		buf.WriteByte(':')
		buf.Write(v)
		return nil
	}
	quoted, err := json.Marshal(value)
	if err != nil {
		return nil, fmt.Errorf("kb: ai kit manifest: %w", err)
	}
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return nil, fmt.Errorf("kb: ai kit manifest: %w", err)
		}
		k, ok := tok.(string)
		if !ok {
			return nil, fmt.Errorf("kb: ai kit manifest: not a JSON object")
		}
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			return nil, fmt.Errorf("kb: ai kit manifest: %w", err)
		}
		if k == key {
			if set {
				continue
			}
			v, set = quoted, true
		}
		if err := member(k, v); err != nil {
			return nil, err
		}
	}
	if !set {
		if err := member(key, quoted); err != nil {
			return nil, err
		}
	}
	buf.WriteByte('}')
	var out bytes.Buffer
	if err := json.Indent(&out, buf.Bytes(), "", "  "); err != nil {
		return nil, fmt.Errorf("kb: ai kit manifest: %w", err)
	}
	out.WriteByte('\n')
	return out.Bytes(), nil
}

// nextAIKitVersion is the version an approval gives after latest. A
// plugin's first approved version is 1.0.0 whatever the bump asks: the
// plugin is released when it is first approved, and starting below 1.0.0
// would only say it is unfinished, which every approved version is not.
func nextAIKitVersion(latest, bump string) (string, error) {
	if latest == "" {
		return "1.0.0", nil
	}
	m := semverPattern.FindStringSubmatch(latest)
	if m == nil {
		return "", fmt.Errorf("kb: ai kit: latest version %q is not x.y.z", latest)
	}
	var n [3]int
	for i := range n {
		v, err := strconv.Atoi(m[i+1])
		if err != nil {
			return "", fmt.Errorf("kb: ai kit: latest version %q: %w", latest, err)
		}
		n[i] = v
	}
	switch bump {
	case "major":
		n = [3]int{n[0] + 1, 0, 0}
	case "minor":
		n = [3]int{n[0], n[1] + 1, 0}
	default:
		n[2]++
	}
	return fmt.Sprintf("%d.%d.%d", n[0], n[1], n[2]), nil
}
