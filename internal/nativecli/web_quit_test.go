package nativecli

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/codeasy-digix/codexm/internal/config"
	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

func TestWebQuitRequiresOperatorAndFreshBrowserTicket(t *testing.T) {
	c := config.Defaults()
	c.Storage.StateDir = t.TempDir()
	c.Runtime.CodexBinary = "/no-runtime"
	w := NewWebChat(t.Context(), c)
	defer w.Close()
	call := webTestCall(t, w, t.Context())
	for _, method := range []string{"web.codexmQuitPreview", "web.codexmQuit"} {
		for _, principal := range []string{"", "member"} {
			if _, err := call(method, map[string]any{"web_principal": principal}); !errors.Is(err, errWebMemberPermissions) {
				t.Fatal("accepted an unprivileged request", method, err)
			}
		}
	}
	operator := map[string]any{"web_principal": webPrimaryUser}
	preview, err := call("web.codexmQuitPreview", operator)
	if err != nil || preview["total"] != float64(0) || preview["confirmation"] != "" || len(w.connections) != 0 {
		t.Fatal("preview should not start a server", preview, err)
	}
	w.quitTickets["isolated-web-test"] = webQuitTicket{token: "expired", expires: time.Now().Add(-time.Second)}
	operator["confirmation"] = "expired"
	if _, err := call("web.codexmQuit", operator); err == nil {
		t.Fatal("accepted an expired ticket")
	}
}

func TestWebQuitReleasesOnlyConfirmedWebWriters(t *testing.T) {
	f := webOnlyFixtureTransport(t, "unix")
	w := NewWebChat(f.ctx, f.c)
	defer w.Close()
	call := webTestCall(t, w, f.ctx)
	create := func(account string) string {
		t.Helper()
		result, err := call("web.create", map[string]any{"account": account, "cwd": f.cmd.Dir})
		if err != nil {
			t.Fatal(err)
		}
		return result["thread"].(map[string]any)["id"].(string)
	}
	send := func(id, account, text, status string) string {
		t.Helper()
		result, err := call("web.send", map[string]any{"thread_id": id, "account": account, "mode": "immediate", "text": text})
		if err != nil {
			t.Fatal(err)
		}
		turn := result["turn_id"].(string)
		waitWebNativeTurn(t, f, w.connections[account], id, turn, status)
		return turn
	}
	external := f.thread()
	externalTurn := f.start(external, "GUI_FIXTURE_ACTIVE_FOREIGN_QUIT")
	active, idle, changed, draft := create("alpha"), create("beta"), create("alpha"), create("beta")
	turn := send(active, "alpha", "GUI_FIXTURE_ACTIVE_QUIT", "inProgress")
	send(idle, "beta", "WEB_QUIT_IDLE", "completed")
	send(changed, "alpha", "WEB_QUIT_BEFORE", "completed")
	if _, err := call("web.send", map[string]any{"thread_id": active, "account": "alpha", "mode": "queue", "text": "KEEP_QUEUED"}); err != nil {
		t.Fatal(err)
	}
	preview, err := call("web.codexmQuitPreview", map[string]any{"web_principal": webPrimaryUser})
	if err != nil || preview["total"] != float64(3) || preview["active"] != float64(1) || preview["drafts"] != float64(1) {
		t.Fatal("wrong preview", preview, err)
	}
	params := map[string]any{"web_principal": webPrimaryUser, "confirmation": preview["confirmation"]}
	body, _ := json.Marshal(params)
	if _, err := w.Dispatch(f.ctx, Request{Version: 1, Owner: "another-browser", Operation: "other-browser-quit-1", Method: "web.codexmQuit", Params: body}); err == nil {
		t.Fatal("another browser used this confirmation")
	}
	changedTurn := send(changed, "alpha", "GUI_FIXTURE_ACTIVE_QUIT_AFTER", "inProgress")
	after := create("beta")
	afterTurn := send(after, "beta", "GUI_FIXTURE_ACTIVE_QUIT_NEW", "inProgress")
	result, err := call("web.codexmQuit", params)
	if err != nil || result["released"] != float64(2) || result["unverified"] != float64(1) {
		t.Fatal("wrong release result", result, err)
	}
	if _, err := call("web.codexmQuit", params); err == nil {
		t.Fatal("reused a consumed confirmation")
	}
	if err := w.dispatchQueued(f.ctx); err != nil {
		t.Fatal(err)
	}
	home := f.c.Runtime.SharedCodexHome
	if cr.WriterBusy(home, active) || cr.WriterBusy(home, idle) {
		t.Fatal("selected web writers are still running")
	}
	q, err := w.readOwnedQueue(active)
	if err != nil || len(q) != 1 || q[0].Text != "KEEP_QUEUED" || q[0].State != "pending" {
		t.Fatal("lost or delivered a queued input", err)
	}
	if pause, err := w.readQueuePause(active); err != nil || pause == "" {
		t.Fatal("expected paused queue", err)
	}
	if pause, err := w.readQueuePause(changed); err != nil || pause != "" {
		t.Fatal("changed chat was paused", err)
	}
	if loaded, err := webLoadedThreads(f.ctx, w.connections["beta"].client); err != nil {
		t.Fatal(err)
	} else if _, ok := loaded[draft]; !ok {
		t.Fatal("discarded an unsaved draft")
	}
	waitWebNativeTurn(t, f, w.connections["alpha"], changed, changedTurn, "inProgress")
	waitWebNativeTurn(t, f, w.connections["beta"], after, afterTurn, "inProgress")
	foreign := &webConnection{client: f.client}
	waitWebNativeTurn(t, f, foreign, external, externalTurn, "inProgress")
	if err := f.client.Call(f.ctx, "thread/resume", map[string]any{"threadId": active, "excludeTurns": true}, nil); err != nil {
		t.Fatal("unable to resume released chat", err)
	}
	waitWebNativeTurn(t, f, foreign, active, turn, "interrupted")
}

func TestWebQuitPreservesAssignedMemberQueue(t *testing.T) {
	f, w, call, id, _, principal := assignedProjectFixture(t, "default_permissions=':read-only'\n")
	request := map[string]any{"thread_id": id, "account": "default", "web_principal": webPrimaryUser, "mode": "immediate", "text": "QUIT_OPERATOR_INITIAL"}
	first, err := call("web.send", request)
	if err != nil {
		t.Fatal(err)
	}
	waitWebNativeTurn(t, f, w.connections["default"], id, first["turn_id"].(string), "completed")
	request["web_principal"], request["text"] = principal, "GUI_FIXTURE_ACTIVE_QUIT_MEMBER"
	active, err := call("web.send", request)
	if err != nil {
		t.Fatal(err)
	}
	waitWebNativeTurn(t, f, w.connections[webMemberSlot+":beta"], id, active["turn_id"].(string), "inProgress")
	request["mode"], request["text"] = "queue", "MEMBER_WAITS"
	if _, err := call("web.send", request); err != nil {
		t.Fatal(err)
	}
	operator := map[string]any{"web_principal": webPrimaryUser}
	preview, err := call("web.codexmQuitPreview", operator)
	if err != nil || preview["active"] != float64(1) {
		t.Fatal("member connection missing from preview", preview, err)
	}
	operator["confirmation"] = preview["confirmation"]
	if _, err := call("web.codexmQuit", map[string]any{"web_principal": principal, "confirmation": preview["confirmation"]}); !errors.Is(err, errWebMemberPermissions) {
		t.Fatal("member could use an operator ticket", err)
	}
	result, err := call("web.codexmQuit", operator)
	if err != nil || result["released"] != float64(1) || cr.WriterBusy(f.c.Runtime.SharedCodexHome, id) {
		t.Fatal("member writer was not released", result, err)
	}
	if err := w.dispatchQueued(f.ctx); err != nil {
		t.Fatal(err)
	}
	if q, err := w.readOwnedQueue(id); err != nil || len(q) != 1 || q[0].Account != "beta" ||
		q[0].Principal != principal || q[0].Text != "MEMBER_WAITS" || q[0].State != "pending" {
		t.Fatal("member queue or pinned account changed", err)
	}
}
