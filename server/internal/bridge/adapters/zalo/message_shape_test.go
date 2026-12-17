package zalo

import (
	"encoding/json"
	"strings"
	"testing"
)

// A card's params are described down to their nested fields, through JSON held
// in a string and through arrays, with the kind of each value and none of what
// it says.
func TestParamPathsNameNestedFieldsNotValues(t *testing.T) {
	item := `{"bankName":"VPBank bí mật","numAcc":"260277488","260277488":1,"amount":50000,"tags":[{"label":"x"}]}`
	params, _ := json.Marshal(map[string]any{
		"item":       json.RawMessage(item),
		"pcItem":     item,
		"canPin":     true,
		"layoutType": 2,
		"metaData":   nil,
	})
	content, _ := json.Marshal(map[string]string{"title": "", "action": "zinstant.bankcard", "params": string(params)})
	got := strings.Join(paramPaths(content), ",")
	for _, p := range []string{"item:obj", "item.bankName:str", "item.tags[].label:str", "pcItem:json", "pcItem~.numAcc:str", "canPin:bool", "layoutType:num", "metaData:null"} {
		if !strings.Contains(","+got+",", ","+p+",") {
			t.Errorf("missing %q in %s", p, got)
		}
	}
	for _, s := range []string{"VPBank", "260277488", "50000"} {
		if strings.Contains(got, s) {
			t.Errorf("paths carry a value %q: %s", s, got)
		}
	}
	if paramPaths(json.RawMessage(`"not json"`)) != nil {
		t.Error("unreadable content has paths")
	}
}
