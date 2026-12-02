package kb

import (
	"errors"
	"regexp"
	"strings"

	"app.local/server/internal/vifold"
)

// What AI never writes into the knowledge base: secrets (keys, tokens, a
// password written out) in any AI write, and identity papers or financial
// account numbers in the memory, whatever the user says. Both are a best
// effort, not a guarantee.

// ErrSecret refuses an AI write that holds something shaped like a secret;
// see SecretError.
var ErrSecret = errors.New("kb: the text holds a secret")

// ErrNeverKept refuses a memory fact holding an identity document or a
// financial account number.
var ErrNeverKept = errors.New("kb: identity document and financial account numbers are never kept in memory")

// SecretError names the kinds of secret found, never their values.
type SecretError struct {
	Kinds []string
}

func (e *SecretError) Error() string {
	return "kb: the text looks like it holds a secret (" + strings.Join(e.Kinds, ", ") +
		"); the knowledge base never stores secrets: remove the value and write where it is kept instead"
}

// Is makes errors.Is(err, ErrSecret) true.
func (e *SecretError) Is(target error) bool { return target == ErrSecret }

var secretShapes = []struct {
	kind    string
	pattern *regexp.Regexp
}{
	{"private key", regexp.MustCompile(`-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----`)},
	{"GitHub token", regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b`)},
	{"GitLab token", regexp.MustCompile(`\bglpat-[A-Za-z0-9_-]{20,}\b`)},
	{"Slack token", regexp.MustCompile(`\bxox[abprs]-[A-Za-z0-9-]{10,}\b`)},
	{"AWS access key", regexp.MustCompile(`\b(?:AKIA|ASIA)[A-Z0-9]{16}\b`)},
	{"Google API key", regexp.MustCompile(`\bAIza[A-Za-z0-9_-]{35}\b`)},
	{"AI provider key", regexp.MustCompile(`(?:^|[^\w-])sk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b`)},
	{"JSON Web Token", regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`)},
}

// assignedSecret is `password: hunter2hunter2`, `DB_PASSWORD="…"` (a DB_ or
// X_ prefix counts); group 1 is the value.
var assignedSecret = regexp.MustCompile("(?i)(?:^|[^a-z0-9])(?:password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\\b[\"']?\\s*[:=]\\s*[\"']?([^\\s\"'`<>,;]{8,})")

// Values that only stand in for a secret, and values that are code.
var (
	secretPlaceholder = regexp.MustCompile(`(?i)^(?:x+|\*+|your[-_].*|.*redacted.*|changeme|example.*|placeholder.*|dummy.*|test.*)$`)
	codeExpression    = regexp.MustCompile(`^[A-Za-z_$][\w$]*(?:[.(/]|$)`)
)

func literalSecretValue(value string) bool {
	if strings.ContainsAny(value[:1], "<$*{[(") || secretPlaceholder.MatchString(value) {
		return false
	}
	if strings.ContainsAny(value, ".()/") && codeExpression.MatchString(value) {
		return false
	}
	return !strings.HasPrefix(value, "/")
}

// SecretKinds returns the kinds of secret found in texts, the assigned
// value last; none for a text without one.
func SecretKinds(texts ...string) []string {
	var kinds []string
	for _, shape := range secretShapes {
		for _, text := range texts {
			if shape.pattern.MatchString(text) {
				kinds = append(kinds, shape.kind)
				break
			}
		}
	}
	for _, text := range texts {
		for _, m := range assignedSecret.FindAllStringSubmatch(text, -1) {
			if literalSecretValue(m[1]) {
				return append(kinds, "password or key value")
			}
		}
	}
	return kinds
}

// refuseSecrets returns a SecretError when any of texts holds a secret.
func refuseSecrets(texts ...string) error {
	if kinds := SecretKinds(texts...); len(kinds) > 0 {
		return &SecretError{Kinds: kinds}
	}
	return nil
}

// The keywords next to a number memory never keeps, folded (no
// diacritics, lower case).
var neverKeptKeywords = `cccd|cmnd|can\s+cuoc|chung\s+minh\s+nhan\s+dan|ho\s+chieu|passport|so\s+tai\s+khoan|stk|` +
	`tai\s+khoan\s+ngan\s+hang|account\s+number|bank\s+account|iban|the\s+tin\s+dung|the\s+ghi\s+no|credit\s+card|` +
	`debit\s+card|card\s+number|visa|mastercard`

const neverKeptNumber = `[a-z]{0,2}\d(?:[\s.-]?\d){6,}`

var (
	neverKeptNear = regexp.MustCompile(`(?:\b(?:` + neverKeptKeywords + `)\b\D{0,24}` + neverKeptNumber + `)|(?:` +
		neverKeptNumber + `\D{0,24}\b(?:` + neverKeptKeywords + `)\b)`)
	cardNumber = regexp.MustCompile(`\b\d(?:[ -]?\d){12,18}\b`)
	dateLike   = regexp.MustCompile(`\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b|\b\d{1,2}[-/.]\d{1,2}[-/.]\d{4}\b`)
)

// holdsNeverKeptNumber reports whether text holds an identity paper or
// financial account number: a number of 7 digits or more next to one of
// those words, or a 13 to 19 digit card number that passes the Luhn check.
// Dates are not numbers of that kind.
func holdsNeverKeptNumber(text string) bool {
	plain := dateLike.ReplaceAllString(vifold.Fold(text), " ")
	if neverKeptNear.MatchString(plain) {
		return true
	}
	for _, m := range cardNumber.FindAllString(plain, -1) {
		digits := strings.Map(func(r rune) rune {
			if r >= '0' && r <= '9' {
				return r
			}
			return -1
		}, m)
		if len(digits) >= 13 && len(digits) <= 19 && passesLuhn(digits) {
			return true
		}
	}
	return false
}

func passesLuhn(digits string) bool {
	sum := 0
	for i := range len(digits) {
		d := int(digits[len(digits)-1-i] - '0')
		if i%2 == 1 {
			d *= 2
			if d > 9 {
				d -= 9
			}
		}
		sum += d
	}
	return sum%10 == 0
}
