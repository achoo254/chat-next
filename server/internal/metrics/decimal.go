package metrics

import (
	"math/big"
	"regexp"
	"strings"
)

// Values are numeric in the database and decimal strings on the wire; the
// server adds them as exact rationals and only turns a ratio into a float
// for a percentage.

// maxFractionDigits bounds the fraction digits of a value written out.
const maxFractionDigits = 10

var decimalPattern = regexp.MustCompile(`^-?(0|[1-9][0-9]{0,17})(\.[0-9]{1,10})?$`)

// parseDecimal reads a decimal written as the wire carries it ("-1234.5").
func parseDecimal(s string) (*big.Rat, bool) {
	s = strings.TrimSpace(s)
	if !decimalPattern.MatchString(s) {
		return nil, false
	}
	r, ok := new(big.Rat).SetString(s)
	return r, ok
}

// mustRat reads a numeric the database wrote; a value it cannot read (it
// cannot happen with numeric::text) counts as 0.
func mustRat(s string) *big.Rat {
	r, ok := new(big.Rat).SetString(s)
	if !ok {
		return new(big.Rat)
	}
	return r
}

// formatRat writes r as a canonical decimal with at most
// maxFractionDigits fraction digits (rounded half away from zero).
func formatRat(r *big.Rat) string {
	s := r.FloatString(maxFractionDigits)
	if strings.Contains(s, ".") {
		s = strings.TrimRight(strings.TrimRight(s, "0"), ".")
	}
	if s == "-0" {
		return "0"
	}
	return s
}

// Change is a value against the one it is compared with: Available when
// both exist; New when the earlier one is 0 and this one is not (a
// percentage would be infinite); Percent otherwise.
type Change struct {
	Available bool
	New       bool
	Percent   float64
}

// changeOf compares cur with prev (either nil when missing).
func changeOf(cur, prev *big.Rat) Change {
	if cur == nil || prev == nil {
		return Change{}
	}
	if prev.Sign() == 0 {
		return Change{Available: true, New: cur.Sign() != 0}
	}
	diff := new(big.Rat).Sub(cur, prev)
	ratio := new(big.Rat).Quo(diff, new(big.Rat).Abs(prev))
	f, _ := ratio.Float64()
	return Change{Available: true, Percent: f * 100}
}
