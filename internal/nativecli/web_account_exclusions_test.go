package nativecli

import (
	"errors"
	"testing"
)

func TestWebAccountExclusionsProtectAllRunningWriters(t *testing.T) {
	f := webOnlyFixture(t)
	w := NewWebChat(f.ctx, f.c)
	defer w.Close()
	call := webTestCall(t, w, f.ctx)
	if _, err := call("web.accountExclusions", map[string]any{"web_principal": "member"}); !errors.Is(err, errWebMemberPermissions) {
		t.Fatal("member could enumerate busy chats", err)
	}
	external := f.thread()
	foreignTurn := f.start(external, "GUI_FIXTURE_ACTIVE_FOREIGN_ACCOUNT")
	waitWebNativeTurn(t, f, &webConnection{client: f.client}, external, foreignTurn, "inProgress")
	start := func(text, status string) string {
		t.Helper()
		chat, err := call("web.create", map[string]any{"account": "alpha", "cwd": f.cmd.Dir})
		if err != nil {
			t.Fatal(err)
		}
		id := chat["thread"].(map[string]any)["id"].(string)
		task, err := call("web.send", map[string]any{"thread_id": id, "account": "alpha", "mode": "immediate", "text": text})
		if err != nil {
			t.Fatal(err)
		}
		waitWebNativeTurn(t, f, w.connections["alpha"], id, task["turn_id"].(string), status)
		return id
	}
	active := start("GUI_FIXTURE_ACTIVE_WEB_ACCOUNT", "inProgress")
	idle := start("WEB_ACCOUNT_IDLE", "completed")
	moving := f.thread()
	w.mu.Lock()
	w.guiTransfers = map[string]bool{moving: true}
	w.mu.Unlock()
	got, err := call("web.accountExclusions", map[string]any{"web_principal": webPrimaryUser})
	if err != nil || got[active] != "running" || got[external] == nil || got[moving] != "unknown" || got[idle] != nil {
		t.Fatal("incorrect active chat filter", got, err)
	}
	if len(w.connections) != 1 {
		t.Fatal("a read opened more account connections")
	}
	waitWebNativeTurn(t, f, &webConnection{client: f.client}, external, foreignTurn, "inProgress")
}
