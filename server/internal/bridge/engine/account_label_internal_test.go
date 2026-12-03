package engine

import "testing"

func TestAccountLabelShowsOnlyTheEndOfTheID(t *testing.T) {
	cases := map[string]string{
		"5012345678":                  "5678",
		"released:42:5012345678":      "5678",
		"released:42:uid:with:colons": "lons",
		"abc":                         "abc",
		"":                            "",
		"người-dùng":                  "dùng",
	}
	for ref, want := range cases {
		if got := accountLabel(ref); got != want {
			t.Errorf("accountLabel(%q) = %q, want %q", ref, got, want)
		}
	}
}
