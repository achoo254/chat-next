package chat

import (
	"math"
	"strings"
	"testing"
	"unicode/utf8"

	appv1 "app.local/server/gen/app/v1"
	"google.golang.org/protobuf/proto"
)

func TestImportedLocationKeepsAPointOnTheMapAndCleansItsText(t *testing.T) {
	got := importedLocation(&appv1.Location{Latitude: 21.0285, Longitude: 105.8542, Title: " Hồ\tGươm\n", Address: strings.Repeat("a", 900)})
	if got == nil || got.GetLatitude() != 21.0285 || got.GetLongitude() != 105.8542 || got.GetTitle() != "Hồ Gươm" {
		t.Fatalf("location = %v", got)
	}
	if n := utf8.RuneCountInString(got.GetAddress()); n != locationAddressMaxRunes || !strings.HasSuffix(got.GetAddress(), "…") {
		t.Fatalf("address has %d runes, want it cut to %d", n, locationAddressMaxRunes)
	}
	// The edges of the map are on it.
	if importedLocation(&appv1.Location{Latitude: -90, Longitude: 180}) == nil {
		t.Fatal("a point on the edge of the map was dropped")
	}
	for _, bad := range []*appv1.Location{
		nil,
		{Latitude: 90.5, Longitude: 0},
		{Latitude: 0, Longitude: -180.1},
		{Latitude: math.NaN(), Longitude: 0},
		{Latitude: 0, Longitude: math.Inf(1)},
	} {
		if got := importedLocation(bad); got != nil {
			t.Fatalf("importedLocation(%v) = %v, want dropped", bad, got)
		}
	}
}

func TestImportedContactKeepsANameAndANumber(t *testing.T) {
	got := importedContact(&appv1.SharedContact{Name: "Lan\x00 Nguyễn", Phone: "+84 (912) 345-678 ext.<b>"})
	want := &appv1.SharedContact{Name: "Lan Nguyễn", Phone: "+84 (912) 345-678"}
	if !proto.Equal(got, want) {
		t.Fatalf("contact = %v, want %v", got, want)
	}
	if got := importedContact(&appv1.SharedContact{Name: strings.Repeat("x", 300)}); utf8.RuneCountInString(got.GetName()) != contactNameMaxRunes {
		t.Fatalf("name has %d runes, want %d", utf8.RuneCountInString(got.GetName()), contactNameMaxRunes)
	}
	// A number too long to be one is dropped; the name stays.
	if got := importedContact(&appv1.SharedContact{Name: "Lan", Phone: strings.Repeat("9", 40)}); got.GetPhone() != "" || got.GetName() != "Lan" {
		t.Fatalf("contact = %v", got)
	}
	for _, bad := range []*appv1.SharedContact{nil, {}, {Name: " \n", Phone: "abc"}} {
		if got := importedContact(bad); got != nil {
			t.Fatalf("importedContact(%v) = %v, want dropped", bad, got)
		}
	}
}

func TestPushTextNamesASharedPlaceOrContact(t *testing.T) {
	cases := map[string]*appv1.Message{
		"📍 Hồ Gươm":     {Location: &appv1.Location{Title: "Hồ Gươm"}},
		"📍 Vị trí":      {Location: &appv1.Location{Latitude: 1}},
		"👤 Lan":         {Contact: &appv1.SharedContact{Name: "Lan", Phone: "1"}},
		"👤 0912":        {Contact: &appv1.SharedContact{Phone: "0912"}},
		"gặp ở đây nhé": {Text: "gặp ở đây nhé", Location: &appv1.Location{Title: "Hồ Gươm"}},
	}
	for want, m := range cases {
		if got := pushText(m); got != want {
			t.Errorf("pushText(%v) = %q, want %q", m, got, want)
		}
	}
}

func TestWithCardTextWritesOutASharedPlaceOrContactAfterTheText(t *testing.T) {
	cases := []struct {
		text string
		m    *appv1.Message
		want string
	}{
		{"", &appv1.Message{Location: &appv1.Location{Latitude: 10.7769, Longitude: 106.7009}},
			"📍 Vị trí\nhttps://www.openstreetmap.org/?mlat=10.776900&mlon=106.700900#map=16/10.776900/106.700900"},
		{"gặp ở đây", &appv1.Message{Location: &appv1.Location{Latitude: -1, Longitude: 2, Title: "Quán"}},
			"gặp ở đây\n\n📍 Quán\nhttps://www.openstreetmap.org/?mlat=-1.000000&mlon=2.000000#map=16/-1.000000/2.000000"},
		{"", &appv1.Message{Contact: &appv1.SharedContact{Name: "Lan", Phone: "+84 912"}}, "👤 Lan\n+84 912"},
		{"", &appv1.Message{Contact: &appv1.SharedContact{Phone: "0912"}}, "👤 0912"},
		{"chỉ chữ", &appv1.Message{}, "chỉ chữ"},
	}
	for _, c := range cases {
		if got := withCardText(c.text, c.m); got != c.want {
			t.Errorf("withCardText(%q, %v) = %q, want %q", c.text, c.m, got, c.want)
		}
	}
}

func TestWithoutCardTextTakesBackOnlyTheCardWrittenOut(t *testing.T) {
	m := &appv1.Message{Contact: &appv1.SharedContact{Name: "Lan", Phone: "0912"}}
	card := withCardText("", m)
	if text, ents := withoutCardText(card, []*appv1.MessageEntity{{Offset: 0, Length: 3}}, m); text != "" || ents != nil {
		t.Fatalf("card alone = %q %v", text, ents)
	}
	bold := &appv1.MessageEntity{Type: appv1.EntityType_ENTITY_TYPE_BOLD, Offset: 0, Length: 4}
	inCard := &appv1.MessageEntity{Type: appv1.EntityType_ENTITY_TYPE_CODE, Offset: 10, Length: 4}
	text, ents := withoutCardText("chào\n\n"+card, []*appv1.MessageEntity{bold, inCard}, m)
	if text != "chào" || len(ents) != 1 || ents[0] != bold {
		t.Fatalf("text and card = %q %v", text, ents)
	}
	// Text the user changed in the other app stays as it is.
	if text, ents := withoutCardText("khác hẳn", []*appv1.MessageEntity{bold}, m); text != "khác hẳn" || len(ents) != 1 {
		t.Fatalf("other text = %q %v", text, ents)
	}
}

func TestCleanLineDropsControlsAndBidiOverrides(t *testing.T) {
	if got := cleanLine("Lan\u202e nauy\u0085Ng\u2066x\u2069"); got != "Lan nauy Ngx" {
		t.Fatalf("cleanLine = %q", got)
	}
}
