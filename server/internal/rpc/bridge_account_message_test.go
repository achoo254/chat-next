package rpc

import (
	"testing"

	"app.local/server/internal/bridge/engine"
)

func TestAccountMessageCarriesTheAccountLabel(t *testing.T) {
	got := accountMessage(engine.AccountView{ID: 7, Source: "telegram", Label: "5678", Status: "active"})
	if got.GetLabel() != "5678" || got.GetSource() != "telegram" {
		t.Fatalf("account = %+v; want the label 5678 of the telegram account", got)
	}
}
