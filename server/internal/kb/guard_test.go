package kb

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// serverRoot is the server module, two levels up from this package.
const serverRoot = "../.."

var createdObject = regexp.MustCompile(`(?i)CREATE\s+(?:TABLE|FUNCTION|VIEW|SEQUENCE)\s+kb\.([a-z_][a-z0-9_]*)`)

// guardedNames are the objects of schema kb, read from its migrations (so a
// new table is guarded as soon as it exists), plus its version table.
func guardedNames(t *testing.T) []string {
	t.Helper()
	names := []string{"goose_db_version"}
	files, err := fs.Glob(migrationsFS, "migrations/*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		b, err := fs.ReadFile(migrationsFS, f)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range createdObject.FindAllStringSubmatch(string(b), -1) {
			names = append(names, strings.ToLower(m[1]))
		}
	}
	if len(names) < 10 {
		t.Fatalf("only %v found in the kb migrations", names)
	}
	return names
}

// bypasses lists the ways text (a string literal of Go code, or SQL)
// reaches the knowledge base tables or its anchor directly.
func bypasses(text string, guarded []string) []string {
	var found []string
	for _, m := range regexp.MustCompile(`(?i)\bkb\s*\.\s*"?([a-z_][a-z0-9_]*)`).FindAllStringSubmatch(text, -1) {
		if slices.Contains(guarded, strings.ToLower(m[1])) {
			found = append(found, "kb."+strings.ToLower(m[1]))
		}
	}
	if regexp.MustCompile(`(?i)\bkb_anchor\b`).MatchString(text) {
		found = append(found, "kb_anchor")
	}
	if regexp.MustCompile(`(?i)search_path[^;]*\bkb\b`).MatchString(text) {
		found = append(found, "search_path with kb")
	}
	return found
}

// goStrings returns every string literal of a Go file.
func goStrings(t *testing.T, path string) []string {
	t.Helper()
	file, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.SkipObjectResolution)
	if err != nil {
		t.Fatalf("%s: %v", path, err)
	}
	var out []string
	ast.Inspect(file, func(n ast.Node) bool {
		if lit, ok := n.(*ast.BasicLit); ok && lit.Kind == token.STRING {
			if s, err := strconv.Unquote(lit.Value); err == nil {
				out = append(out, s)
			}
		}
		return true
	})
	return out
}

// Package kb is the only code that queries the knowledge base tables:
// every other Go file of the server (tests included) and every chat
// migration but the one that creates schema kb stay away from them.
func TestNoQueryOutsidePackage(t *testing.T) {
	guarded := guardedNames(t)
	self, err := filepath.Abs(".")
	if err != nil {
		t.Fatal(err)
	}
	root, err := filepath.Abs(serverRoot)
	if err != nil {
		t.Fatal(err)
	}
	var violations []string
	scanned := 0
	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if path == self || d.Name() == "node_modules" || d.Name() == "testdata" || strings.HasPrefix(d.Name(), ".") && path != root {
				return filepath.SkipDir
			}
			return nil
		}
		rel, _ := filepath.Rel(root, path)
		var texts []string
		switch {
		case strings.HasSuffix(path, ".go"):
			texts = goStrings(t, path)
		case strings.HasSuffix(path, ".sql"):
			if rel == filepath.Join("migrations", "0102_kb_schema.sql") {
				return nil
			}
			b, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			texts = []string{string(b)}
		default:
			return nil
		}
		scanned++
		for _, text := range texts {
			for _, v := range bypasses(text, guarded) {
				violations = append(violations, rel+": "+v)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if scanned < 100 {
		t.Fatalf("only %d files scanned", scanned)
	}
	if len(violations) > 0 {
		t.Fatalf("knowledge base tables queried outside package kb:\n%s", strings.Join(violations, "\n"))
	}
}

func TestBypassesCatchesEachKind(t *testing.T) {
	guarded := []string{"documents", "versions", "goose_db_version"}
	for text, want := range map[string]string{
		`SELECT * FROM kb.documents`:                   "kb.documents",
		`select 1 from KB . "versions"`:                "kb.versions",
		`UPDATE public.kb_anchor SET switch_epoch = 0`: "kb_anchor",
		`SET search_path TO kb, public`:                "search_path with kb",
		`SELECT * FROM kb.goose_db_version`:            "kb.goose_db_version",
	} {
		if got := bypasses(text, guarded); len(got) != 1 || got[0] != want {
			t.Errorf("%q: got %v, want %s", text, got, want)
		}
	}
	for _, text := range []string{`https://kb.hoandat.com/d/1`, `SELECT * FROM documents`, `kb.New(pool)`, `kbx.documents`} {
		if got := bypasses(text, guarded); len(got) != 0 {
			t.Errorf("%q: false positive %v", text, got)
		}
	}
}
