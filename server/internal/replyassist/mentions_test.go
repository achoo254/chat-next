package replyassist

import (
	"maps"
	"slices"
	"testing"
)

func TestCallNames(t *testing.T) {
	for _, c := range []struct {
		name, address string
		want          []string
	}{
		{"Anh Bảo CEO", "", []string{"Anh Bảo CEO", "Bảo CEO"}},
		{"Minh", "anh Minh", []string{"Minh"}},
		{"Chị Lan", "chị Lan", []string{"Chị Lan", "Lan"}},
		{"Lan kế toán", "", []string{"Lan kế toán"}},
		{"", "anh hai", nil},
		{"", "em yêu", nil},
		{"anh hai", "Anh Hai", []string{"Hai"}},
		{"Anh", "chị", nil},
		{"Anh Chị", "", nil},
		{"trang", "", nil},
		{"Mr. Smith", "", []string{"Mr. Smith", "Smith"}},
		{"🔥", "", nil},
	} {
		if got := callNames(c.name, c.address); !slices.Equal(got, c.want) {
			t.Errorf("%q, %q: %q, want %q", c.name, c.address, got, c.want)
		}
	}
}

func TestMentioned(t *testing.T) {
	names := []label{{5, "Minh"}, {6, "Trang"}, {7, "Anh Bảo CEO"}, {7, "Bảo CEO"}, {8, "An"}, {9, "Bình"}, {10, "Lan"}, {11, "Lan"}}
	others := []label{{5, "Anh Minh"}, {6, "Trang"}, {7, "Anh Bảo CEO"}, {8, "An"}, {9, "Bình"}, {10, "Lan"}, {11, "Lan"}}
	for text, want := range map[string][]int64{
		"gửi Minh hợp đồng":                      {5},
		"gửi anh Minh, Trang nhé":                {5, 6},
		"hỏi Anh Bảo CEO chưa":                   {7},
		"Anh Bảo CEO hỏi":                        {7}, // several words, also first
		"Bảo CEO":                                {7},
		"trang web này, an toàn, bình thường":    nil,
		"Trang web lỗi rồi":                      nil,
		"Xong.\nTrang web lỗi. An toàn! Bình":    nil,
		"- Trang web\n2) An toàn\n\"Bình thường": nil,
		"(a) Trang web":                          nil,
		"(1) Trang web":                          nil,
		"- a) Trang web":                         nil,
		"Xong. 1) Trang web":                     nil,
		"a) Trang web lỗi\nB. Trang web lỗi":     nil,
		"Nguyễn Anh Tuấn, Lê Anh Trang":          nil, // a middle name
		"hỏi Anh Trang nhé":                      {6},
		"có 2 Trang":                             {6},
		"Trang web lỗi, hỏi Trang nhé":           {6}, // once clearly a name
		"gửi Minh Anh":                           nil, // a longer name no one knows
		"gửi Hoàng Minh":                         nil,
		"gửi Hoàng, Minh":                        {5},
		"gửi Minh-Anh, @Minh, x@Minh.vn, a_Minh": nil,
		"gửi Minh Em":                            nil,
		"gửi Minh em nhé":                        {5},
		"hỏi Lan":                                nil, // two people
		"hỏi MINH, minh, Mình":                   nil,
		"":                                       nil,
	} {
		got := slices.Sorted(maps.Keys(mentioned([]string{text}, names, others)))
		if !slices.Equal(got, want) {
			t.Errorf("%q names %v, want %v", text, got, want)
		}
	}
}

func TestMentionedNameOthersHave(t *testing.T) {
	names := []label{{5, "Minh"}}
	text := []string{"gửi Minh nhé"}
	for other, want := range map[string]int{"minh anh": 0, "ANH MINH": 0, "Minhh": 1, "Mình": 1, "Lan": 1} {
		if got := mentioned(text, names, []label{{5, "Minh"}, {6, other}}); len(got) != want {
			t.Errorf("with %q: %v", other, got)
		}
	}
}

func TestRankMentioned(t *testing.T) {
	found := map[int64][]int{}
	for id := int64(1); id <= 7; id++ {
		found[id] = []int{0}
	}
	found[7] = []int{0, 1}
	if got := rankMentioned(found); !slices.Equal(got, []int64{7, 1, 2, 3, 4}) {
		t.Errorf("one text: %v", got)
	}
	found = map[int64][]int{}
	for id := int64(1); id <= maxMentioned+10; id++ {
		found[id] = []int{int(id)}
	}
	if got := rankMentioned(found); len(got) != maxMentioned || got[0] != 1 {
		t.Errorf("many texts: %v", got)
	}
}
