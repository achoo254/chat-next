package share

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestDescribe(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"first paragraph after a heading", "# Tiêu đề\n\n> **TL;DR**\n\nDHCP cấp **địa chỉ IP** cho máy\ntrong mạng [LAN](https://x/y).\n\nĐoạn hai.", "DHCP cấp địa chỉ IP cho máy trong mạng LAN."},
		{"skips code, lists and directives", "```\ncode\n```\n- một\n1. hai\n:::tip\nx\n:::\n\nXem [[Đích|bài kia]] và `lệnh`.", "Xem bài kia và lệnh."},
		{"nothing to describe", "# Chỉ có tiêu đề\n\n- danh sách", ""},
	}
	for _, c := range cases {
		if got := describe(c.in); got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
	long := describe(strings.Repeat("từ ", 200))
	if n := utf8.RuneCountInString(long); n > descriptionLimit+1 || !strings.HasSuffix(long, "…") {
		t.Errorf("long text: %d characters %q", n, long)
	}
}
