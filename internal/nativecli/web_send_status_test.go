package nativecli

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestWebSendReceiptBoundToBrowserAndThread(t *testing.T) {
	c := fixture(t)
	const owner = "browser-fixture"
	params := json.RawMessage(`{"thread_id":"` + fixtureID + `","text":"example","mode":"immediate","web_principal":"owner"}`)
	for _, tc := range []struct {
		id, status string
		failure    error
	}{
		{"operation-accepted", "accepted", nil},
		{"operation-not-sent", "not_sent", errWebInputWriterNotSent},
		{"operation-uncertain", "unknown", errWebInputUnconfirmed},
	} {
		t.Run(tc.id, func(t *testing.T) {
			r := Request{Owner: owner, Operation: tc.id, Method: "web.send", Params: params}
			p := webParams{Thread: fixtureID, Request: tc.id, Principal: webPrimaryUser}
			calls := 0
			for range 2 {
				_, err := mutate(c, r, func() (any, error) {
					calls++
					before, err := webSendStatus(c, owner, p)
					if err != nil || before["status"] != "pending" {
						t.Fatalf("in flight: %v %v", before, err)
					}
					return map[string]string{"thread_id": fixtureID, "mode": "start", "status": "accepted"}, tc.failure
				}, true)
				if !errors.Is(err, tc.failure) {
					t.Fatal(err)
				}
			}
			result, err := webSendStatus(c, owner, p)
			if err != nil || result["status"] != tc.status || calls != 1 {
				t.Fatalf("got %v %v, calls %d", result, err, calls)
			}
			other, err := webSendStatus(c, "unrelated-browser", p)
			if err != nil || other["status"] != "unknown" {
				t.Fatal(other, err)
			}
			p.Thread = "11111111-2222-4333-8444-666666666666"
			other, err = webSendStatus(c, owner, p)
			if err != nil || other["status"] != "unknown" {
				t.Fatal(other, err)
			}
		})
	}
}

func TestLegacyWriterReceiptRequiresExactPlainInput(t *testing.T) {
	c := fixture(t)
	const owner = "browser-fixture"
	p := webParams{Thread: fixtureID, Request: "operation-legacy", Principal: webPrimaryUser}
	file := operationFile(c, owner, p.Request)
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ text, status string }{{"example", "not_sent"}, {"/goal example", "unknown"}} {
		data, _ := json.Marshal(map[string]any{"text": tc.text, "thread_id": fixtureID, "mode": "immediate", "web_principal": webPrimaryUser})
		digest := sha256.Sum256(append([]byte("web.send\x00"), data...))
		old, _ := json.Marshal(operation{Fingerprint: fmt.Sprintf("%x", digest), Done: true, Error: legacyWriterDeadline})
		if err := os.WriteFile(file, old, 0600); err != nil {
			t.Fatal(err)
		}
		for _, proof := range []struct {
			raw  json.RawMessage
			want string
		}{{nil, "needs_proof"}, {json.RawMessage(`{"text":"other"}`), "unknown"}, {data, tc.status}} {
			p.PriorInput = proof.raw
			got, err := webSendStatus(c, owner, p)
			if err != nil || got["status"] != proof.want {
				t.Fatal(got, err)
			}
		}
	}
}

func TestWebSendRecoveryClosesOnlyMissingReceiptInItsBrowser(t *testing.T) {
	c := fixture(t)
	const owner = "browser-fixture"
	const id = "operation-delayed"
	scope := sha256.Sum256([]byte("codexm-history\x00" + owner))
	p := webParams{Thread: fixtureID, Request: id, RecoveryScope: fmt.Sprintf("%x", scope)}
	params := json.RawMessage(`{"thread_id":"` + fixtureID + `","mode":"immediate","text":"delayed fixture"}`)
	if receipt, err := webSendStatus(c, "new-browser-after-login", p); err != nil || receipt["status"] != "unknown" {
		t.Fatal(receipt, err)
	}
	if _, err := os.Stat(operationFile(c, "new-browser-after-login", id)); !os.IsNotExist(err) {
		t.Fatal("a changed browser session acquired a cancellation receipt", err)
	}
	if receipt, err := webSendStatus(c, owner, p); err != nil || receipt["status"] != "not_sent" {
		t.Fatal(receipt, err)
	}
	r := Request{Owner: owner, Operation: id, Method: "web.send", Params: params}
	_, err := mutate(c, r, func() (any, error) {
		t.Fatal("the delayed send was dispatched after its cancellation receipt")
		return nil, nil
	}, true)
	if !errors.Is(err, errWebSendCanceled) || bridgeErrorCode(err) != "input_not_sent" {
		t.Fatal(err)
	}

	r.Operation = "operation-admitted"
	p.Request = r.Operation
	_, err = mutate(c, r, func() (any, error) {
		if receipt, err := webSendStatus(c, owner, p); err != nil || receipt["status"] != "pending" {
			t.Fatal("recovery canceled an admitted send", receipt, err)
		}
		return map[string]string{"status": "accepted", "mode": "queue"}, nil
	}, true)
	if err != nil {
		t.Fatal(err)
	}
	if receipt, err := webSendStatus(c, owner, p); err != nil || receipt["status"] != "accepted" {
		t.Fatal("recovery replaced an accepted send", receipt, err)
	}
}

func TestWebWriterQueueRetriesOnlyUndispatchedInput(t *testing.T) {
	w := NewWebChat(context.Background(), fixture(t))
	defer w.Close()
	for _, tc := range []struct {
		err   error
		state string
	}{{errWebInputWriterNotSent, "pending"}, {errWebInputUnconfirmed, "sending"}} {
		q := []webQueuedInput{{ID: "web-first", State: "sending"}, {ID: "web-second", State: "held"}}
		if err := w.finishQueuedInput(fixtureID, q, 0, tc.err); err != nil {
			t.Fatal(err)
		}
		saved, err := w.readOwnedQueue(fixtureID)
		if err != nil || len(saved) != 2 || saved[0].State != tc.state || saved[1].State != "held" {
			t.Fatal(saved, err)
		}
	}
	q := []webQueuedInput{{State: "blocked", Detail: legacyWriterDeadline}, {State: "blocked", Detail: legacyWriterDeadline, Goal: true},
		{State: "sending", Detail: legacyWriterDeadline}, {State: "paused", Detail: legacyWriterDeadline}}
	if err := w.saveOwnedQueue(fixtureID, q); err != nil {
		t.Fatal(err)
	}
	saved, err := w.readOwnedQueue(fixtureID)
	if err != nil || len(saved) != len(q) {
		t.Fatal(saved, err)
	}
	for i, state := range []string{"pending", "blocked", "sending", "paused"} {
		if saved[i].State != state {
			t.Fatal(saved[i])
		}
	}
}

func TestWebOfficialSteerAfterWriterDeadline(t *testing.T) {
	f := webOnlyFixture(t)
	w := NewWebChat(f.ctx, f.c)
	defer w.Close()
	call := webTestCall(t, w, f.ctx)
	created, err := call("web.create", map[string]any{"account": "alpha", "cwd": f.cmd.Dir})
	if err != nil {
		t.Fatal(err)
	}
	id := created["thread"].(map[string]any)["id"].(string)
	first, err := call("web.send", map[string]any{"thread_id": id, "account": "alpha", "mode": "immediate", "text": "GUI_FIXTURE_ACTIVE_ALPHA"})
	if err != nil {
		t.Fatal(err)
	}
	turn := first["turn_id"].(string)
	conn := w.connections["alpha"]
	waitWebNativeTurn(t, f, conn, id, turn, "inProgress")
	real, err := exec.LookPath("lsof")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	t.Setenv("WRITER_TEST_DIR", dir)
	t.Setenv("WRITER_TEST_LSOF", real)
	// A full machine scan can block indefinitely. Only targeted process
	// checks should be needed for our own live, loaded official writer.
	script := `#!/bin/sh
case " $* " in
  *" -p "*) exec "$WRITER_TEST_LSOF" "$@" ;;
esac
echo probe >>"$WRITER_TEST_DIR/full-scan"
exec sleep 30
`
	if err := os.WriteFile(filepath.Join(dir, "lsof"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	owner, err := w.openInputOwnerFor(f.ctx, id, conn.process.PID, false)
	if err != nil {
		t.Fatal(err)
	}
	stale := *owner
	stale.incarnation += "-replaced"
	err = w.verifyWebSendOwner(f.ctx, &stale, id, false)
	owner.release()
	if err == nil {
		t.Fatal("an old incarnation of the same PID was accepted")
	}
	const marker = "SLOW_WRITER_SINGLE_INPUT"
	args, _ := json.Marshal(map[string]any{"thread_id": id, "account": "alpha", "mode": "immediate", "text": marker})
	r := Request{Version: 1, Owner: "browser-fixture", Operation: "writer-timeout-fixture", Method: "web.send", Params: args}
	for range 2 {
		reply, err := w.Dispatch(f.ctx, r)
		b, _ := json.Marshal(reply)
		var accepted struct {
			Mode string
			Turn string `json:"turn_id"`
		}
		if err != nil || json.Unmarshal(b, &accepted) != nil || accepted.Mode != "steer" || accepted.Turn != turn {
			t.Fatal(string(b), err)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "full-scan")); !os.IsNotExist(err) {
		t.Fatal("ordinary web send depended on a full process scan", err)
	}
	f.once.Do(func() { close(f.release) })
	waitWebNativeTurn(t, f, conn, id, turn, "completed")
	chat, _, err := conn.client.Recent(f.ctx, id, 2, "")
	if err != nil || len(chat.Turns) != 1 {
		t.Fatal("unexpected turn count", err)
	}
	count := 0
	for _, item := range chat.Turns[0].Items {
		if item.Type == "userMessage" {
			for _, part := range item.Content {
				if part.Text == marker {
					count++
				}
			}
		}
	}
	if count != 1 {
		t.Fatalf("native transcript contains %d copies of the instruction", count)
	}
	next, err := call("web.send", map[string]any{"thread_id": id, "account": "alpha", "mode": "immediate", "text": "WEB_WRITER_NEW_TURN"})
	if err != nil || next["mode"] != "start" {
		t.Fatal("could not start the next turn on this writer", next, err)
	}
	waitWebNativeTurn(t, f, conn, id, next["turn_id"].(string), "completed")
	if _, err := os.Stat(filepath.Join(dir, "full-scan")); !os.IsNotExist(err) {
		t.Fatal("new turn on an open chat depended on a full process scan", err)
	}
}

func TestWebOfficialDispatchesPreviouslyBlockedWriterInputOnce(t *testing.T) {
	f := webOnlyFixture(t)
	w := NewWebChat(f.ctx, f.c)
	defer w.Close()
	call := webTestCall(t, w, f.ctx)
	created, err := call("web.create", map[string]any{"account": "alpha", "cwd": f.cmd.Dir})
	if err != nil {
		t.Fatal(err)
	}
	id := created["thread"].(map[string]any)["id"].(string)
	const marker = "QUEUE_WRITER_RECOVERY_ONCE"
	conn := w.connections["alpha"]
	q := []webQueuedInput{{ID: webQueueID + "11111111-3333-4000-8000-000000000001", Text: marker, Account: "alpha",
		Identity: queueLoginKey(conn), State: "blocked", Detail: legacyWriterDeadline}}
	if err := w.saveOwnedQueue(id, q); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := w.dispatchQueued(f.ctx); err != nil {
			t.Fatal(err)
		}
	}
	saved, err := w.readOwnedQueue(id)
	if err != nil || len(saved) != 0 {
		t.Fatalf("queued input did not drain: %#v %v", saved, err)
	}
	// A fresh native draft may not expose its first turn through list_turns
	// until the rollout is materialized.
	for until := time.Now().Add(12 * time.Second); time.Now().Before(until); {
		chat, _, err := conn.client.Recent(f.ctx, id, 2, "")
		if err == nil && len(chat.Turns) == 1 && chat.Turns[0].Status == "completed" {
			assertFixtureModelLogin(t, f, marker, "alpha")
			return
		}
		time.Sleep(80 * time.Millisecond)
	}
	t.Fatal("expected exactly one completed turn from the recovered queue entry")
}
