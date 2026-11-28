package chat

import (
	"testing"

	appv1 "app.local/server/gen/app/v1"
)

func TestTwoLinesOfANewPhotoAreTheSameChangeWhateverPhotoTheyName(t *testing.T) {
	withPhoto := &appv1.MessageAction{Kind: &appv1.MessageAction_PhotoChanged{PhotoChanged: &appv1.ActionPhotoChanged{Photo: &appv1.MediaRef{FileId: "f1"}}}}
	bare := &appv1.MessageAction{Kind: &appv1.MessageAction_PhotoChanged{PhotoChanged: &appv1.ActionPhotoChanged{}}}
	if !sameServiceAction(withPhoto, bare) {
		t.Fatal("Chat's new-photo line and the other app's are not matched")
	}
	title := func(s string) *appv1.MessageAction {
		return &appv1.MessageAction{Kind: &appv1.MessageAction_TitleChanged{TitleChanged: &appv1.ActionTitleChanged{Title: s}}}
	}
	if !sameServiceAction(title("A"), title("A")) || sameServiceAction(title("A"), title("B")) || sameServiceAction(bare, title("A")) {
		t.Fatal("other lines must match only when they say the same thing")
	}
}
