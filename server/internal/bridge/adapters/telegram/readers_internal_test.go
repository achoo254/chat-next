package telegram

import (
	"testing"

	"github.com/gotd/td/tg"
)

func TestReadersOfNamesKnownUsersAndLeavesOutTheOwner(t *testing.T) {
	dates := []tg.ReadParticipantDate{{UserID: 7, Date: 100}, {UserID: 1, Date: 90}, {UserID: 9, Date: 80}}
	named := map[int64]*tg.User{7: {ID: 7, FirstName: "Đô"}}
	got := readersOf(dates, named, 1)
	if len(got) != 2 {
		t.Fatalf("readers = %+v, want 2 (the owner left out)", got)
	}
	if got[0].Participant.ID != "7" || got[0].Participant.Name != "Đô" || got[0].Participant.NameUnknown || got[0].At.Unix() != 100 {
		t.Fatalf("named reader = %+v", got[0])
	}
	if got[1].Participant.ID != "9" || !got[1].Participant.NameUnknown {
		t.Fatalf("reader without a known hash = %+v, want a placeholder name", got[1])
	}
}

func TestOnlyGroupsHaveReaders(t *testing.T) {
	for conv, want := range map[string]bool{prefixChat + "5": true, prefixChannel + "5": true, prefixUser + "5": false} {
		if isGroupConv(conv) != want {
			t.Fatalf("isGroupConv(%q) = %v", conv, !want)
		}
	}
}
