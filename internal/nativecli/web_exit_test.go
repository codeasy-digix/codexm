package nativecli

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/codeasy-digix/codexm/internal/catalog"
	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

func TestWebExitReleasesOnlyTheSelectedChat(t *testing.T) {
	for _, name := range []string{"idle", "running"} {
		t.Run(name, func(t *testing.T) {
			f := webOnlyFixture(t)
			w := NewWebChat(f.ctx, f.c)
			defer w.Close()
			call := webTestCall(t, w, f.ctx)
			start := func(text string) (string, string) {
				t.Helper()
				created, err := call("web.create", map[string]any{"account": "alpha", "cwd": f.cmd.Dir})
				if err != nil {
					t.Fatal(err)
				}
				id := created["thread"].(map[string]any)["id"].(string)
				result, err := call("web.send", map[string]any{"thread_id": id, "account": "alpha", "mode": "immediate", "text": text})
				if err != nil {
					t.Fatal(err)
				}
				return id, result["turn_id"].(string)
			}
			neighbor, neighborTurn := start("GUI_FIXTURE_ACTIVE_EXIT_NEIGHBOR")
			message, status := "EXIT_SAVED_HISTORY", "completed"
			if name == "running" {
				message, status = "GUI_FIXTURE_ACTIVE_EXIT_TARGET", "inProgress"
			}
			id, turn := start(message)
			owner := w.connections["alpha"]
			waitWebNativeTurn(t, f, owner, id, turn, status)
			home := f.c.Runtime.SharedCodexHome
			if !cr.WriterBusy(home, id) {
				t.Fatal("the web client did not own the chat before exit")
			}
			params := map[string]any{"thread_id": id, "account": "beta"}
			const queuedText = "EXIT_KEEP_THIS_INPUT_QUEUED"
			if name == "running" {
				if _, err := call("web.send", map[string]any{"thread_id": id, "account": "alpha", "mode": "queue", "text": queuedText}); err != nil {
					t.Fatal(err)
				}
				if _, err := call("web.exit", params); !errors.Is(err, errWebAccountBusy) {
					t.Fatal("an active chat exited without a confirmed turn", err)
				}
				params["turn_id"] = neighborTurn
				if _, err := call("web.exit", params); err == nil || !strings.Contains(err.Error(), "현재 작업이 바뀌었습니다") {
					t.Fatal("an unrelated turn was accepted", err)
				}
				if pause, err := w.readQueuePause(id); err != nil || pause != "" {
					t.Fatal("a rejected exit paused the queue", err)
				}
				params["turn_id"] = turn
				status = "interrupted"
			}
			result, err := call("web.exit", params)
			if err != nil || result["status"] != "released" || result["thread_id"] != id || cr.WriterBusy(home, id) {
				t.Fatal("exit did not release the selected writer", result, err)
			}
			if len(w.connections) != 1 || w.connections["alpha"] != owner {
				t.Fatal("exit replaced or opened a server")
			}
			if err := w.verifyOwner(f.ctx, owner, neighbor, true); err != nil {
				t.Fatal("exit affected the neighboring writer", err)
			}
			waitWebNativeTurn(t, f, owner, neighbor, neighborTurn, "inProgress")
			if err := w.dispatchQueued(f.ctx); err != nil || cr.WriterBusy(home, id) {
				t.Fatal("queue dispatch reclaimed an exited chat", err)
			}
			if name == "running" {
				queue, err := w.readOwnedQueue(id)
				if err != nil || len(queue) != 1 || queue[0].Text != queuedText || queue[0].State != "pending" {
					t.Fatal("exit did not preserve pending input", err)
				}
				if pause, err := w.readQueuePause(id); err != nil || pause == "" {
					t.Fatal("exit did not pause the queue", err)
				}
			}
			// A separate official runtime can now take the same thread and history.
			if err := f.client.Call(f.ctx, "thread/resume", map[string]any{"threadId": id, "excludeTurns": true}, nil); err != nil {
				t.Fatal("the second client could not resume the released chat", err)
			}
			owners, err := webHandoffWriters(f.ctx, home, id)
			if err != nil || len(owners) != 1 || owners[0] != f.cmd.Process.Pid {
				t.Fatal("the second client did not acquire the same ID", owners, err)
			}
			waitWebNativeTurn(t, f, &webConnection{client: f.client}, id, turn, status)
			saved, _, err := f.client.Recent(f.ctx, id, 10, "")
			data, _ := json.Marshal(saved.Turns)
			if err != nil || !strings.Contains(string(data), message) || strings.Contains(string(data), queuedText) {
				t.Fatal("the resumed chat did not preserve its saved history", err)
			}
			if _, err := call("web.exit", params); !errors.Is(err, errWebExitOwner) {
				t.Fatal("exit accepted another client's writer", err)
			}
			if !cr.WriterBusy(home, id) {
				t.Fatal("the other client's writer was closed")
			}
		})
	}
}

func TestWebExitOfficialExternalSocket(t *testing.T) {
	f := webOnlyFixtureTransport(t, "unix")
	w := NewWebChat(f.ctx, f.c)
	defer w.Close()
	call := webTestCall(t, w, f.ctx)
	id, neighbor := f.thread(), f.thread()
	turn := f.start(id, "GUI_FIXTURE_ACTIVE_EXIT_EXTERNAL")
	neighborTurn := f.start(neighbor, "GUI_FIXTURE_ACTIVE_EXIT_NEIGHBOR")
	owner := &webConnection{client: f.client}
	waitWebNativeTurn(t, f, owner, id, turn, "inProgress")

	if _, err := call("web.exit", map[string]any{"thread_id": id, "turn_id": turn,
		"web_principal": strings.Repeat("a", 64)}); !errors.Is(err, errWebExitOwner) {
		t.Fatal("member session addressed an unrestricted native writer", err)
	}
	if _, err := call("web.exit", map[string]any{"thread_id": id, "turn_id": neighborTurn}); err == nil {
		t.Fatal("exit accepted the neighboring chat's turn")
	}
	if pause, err := w.readQueuePause(id); err != nil || pause != "" {
		t.Fatal("rejecting a stale exit paused the queue", err)
	}
	result, err := call("web.exit", map[string]any{"thread_id": id, "turn_id": turn})
	if err != nil || result["status"] != "released" || result["thread_id"] != id {
		t.Fatal("exit did not release the socket-owned chat", result, err)
	}
	waitWebNativeTurn(t, f, owner, id, turn, "interrupted")
	assertWebExitCanArchive(t, f, call, id, neighbor, neighborTurn)
}

func TestWebExitOfficialGUIRelay(t *testing.T) {
	for _, active := range []bool{false, true} {
		name := "idle"
		if active {
			name = "running"
		}
		t.Run(name, func(t *testing.T) {
			f := webOnlyFixture(t)
			id, relay, neighbor := f.thread(), f.thread(), f.thread()
			f.start(relay, "RELAY_READY_FOR_EXIT")
			f.completed(relay, 1)
			neighborTurn := f.start(neighbor, "GUI_FIXTURE_ACTIVE_EXIT_NEIGHBOR")
			text := "EXIT_SAVED_GUI_HISTORY"
			if active {
				text = "GUI_FIXTURE_ACTIVE_EXIT_GUI_TARGET"
			}
			turn := f.start(id, text)
			if !active {
				f.completed(id, 1)
			}
			f.c.Path, f.c.Runtime.WebGUIRelay = filepath.Join(f.cmd.Dir, "fixture.toml"), relay
			w := webWithGUIFixture(t, f)
			defer w.Close()
			call := webTestCall(t, w, f.ctx)
			state := "completed"
			if active {
				state = "inProgress"
			}
			waitWebNativeTurn(t, f, &webConnection{client: f.client}, id, turn, state)
			gui, err := w.identifyGUI(f.ctx, f.cmd.Process.Pid)
			if err != nil {
				t.Fatal(err)
			}
			for end := time.Now().Add(8 * time.Second); ; time.Sleep(100 * time.Millisecond) {
				activity := w.readWebProcessActivity(f.ctx, f.c.Runtime.SharedCodexHome, id, gui.Writer)
				if activity.State == "idle" && !active || activity.State == "running" && active && activity.TurnID == turn {
					break
				}
				if time.Now().After(end) {
					t.Fatal("GUI fixture activity was not recorded", activity)
				}
			}
			if err := w.saveOwnedQueue(id, []webQueuedInput{{ID: "pending-fixture-input", Text: "Keep queued input", State: "pending"}}); err != nil {
				t.Fatal(err)
			}
			before, err := os.ReadFile(w.queuePath(id))
			if err != nil {
				t.Fatal(err)
			}
			params := map[string]any{"thread_id": id}
			expectedTurn := ""
			if active {
				if _, err := call("web.exit", params); !errors.Is(err, errWebGUITransferChanged) {
					t.Fatal("GUI exit accepted no expected turn", err)
				}
				params["turn_id"], expectedTurn = turn, turn
			}
			result, err := call("web.exit", params)
			request, _ := result["relay_id"].(string)
			if err != nil || result["status"] != "pending" || result["thread_id"] != id || !webRelayID.MatchString(request) {
				t.Fatal("exit did not use the verified GUI relay", result, err)
			}
			if _, err := call("web.exit", params); !errors.Is(err, errWebGUITransferPending) {
				t.Fatal("a second exit tried to release the chat while the first was pending", err)
			}
			var payload bytes.Buffer
			if err := claimGUIRelay(f.ctx, f.c, request, verifyGUIRelayClaim, &payload); err != nil {
				t.Fatal(err)
			}
			var input map[string]string
			if err := json.Unmarshal(payload.Bytes(), &input); err != nil || len(input) != 2 || input["thread_id"] != id || input["expected_turn"] != expectedTurn {
				t.Fatal("exit relay lost the selected thread or turn", err)
			}
			f.completed(relay, 2)
			if err := f.client.Call(f.ctx, "thread/archive", map[string]string{"threadId": id}, nil); err != nil {
				t.Fatal(err)
			}
			if err := completeGUIRelay(f.c, relay, request, "accepted"); err != nil {
				t.Fatal(err)
			}
			for end := time.Now().Add(12 * time.Second); ; time.Sleep(100 * time.Millisecond) {
				status, err := call("web.guiRelayStatus", map[string]any{"thread_id": id, "request_id": request})
				if err == nil && status["status"] == "accepted" && !w.guiTransferActive(id) {
					break
				}
				if err != nil || status["status"] != "pending" && status["status"] != "accepted" || time.Now().After(end) {
					t.Fatal("GUI exit never confirmed writer release and restoration", status, err)
				}
			}
			if pause, err := w.readQueuePause(id); err != nil || pause == "" || strings.HasPrefix(pause, guiHandoffPausePrefix) {
				t.Fatal("exit did not save a persistent queue pause", err)
			}
			if err := w.advanceOwnedQueue(f.ctx, id); err != nil {
				t.Fatal("paused queue failed", err)
			}
			if after, err := os.ReadFile(w.queuePath(id)); err != nil || !bytes.Equal(before, after) {
				t.Fatal("exit changed or ran a pending input", err)
			}
			if active {
				state = "interrupted"
			}
			waitWebNativeTurn(t, f, &webConnection{client: f.client}, id, turn, state)
			assertWebExitCanArchive(t, f, call, id, neighbor, neighborTurn)
			if !cr.WriterBusy(f.c.Runtime.SharedCodexHome, relay) || f.requests() != 4 {
				t.Fatal("exit affected the relay or reopened the target", f.requests())
			}
		})
	}
}

func assertWebExitCanArchive(t *testing.T, f *guiControlFixture, call func(string, any) (map[string]any, error), id, neighbor, neighborTurn string) {
	t.Helper()
	home := f.c.Runtime.SharedCodexHome
	if archived, err := catalog.Archived(f.ctx, home, id); err != nil || archived || cr.WriterBusy(home, id) {
		t.Fatal("exit left the target archived or held by a writer", err)
	}
	if _, err := call("web.archive", map[string]any{"thread_id": id, "archived": true}); err != nil {
		t.Fatal("the exited chat could not be archived from the web", err)
	}
	if archived, err := catalog.Archived(f.ctx, home, id); err != nil || !archived {
		t.Fatal("the requested chat was not archived", err)
	}
	waitWebNativeTurn(t, f, &webConnection{client: f.client}, neighbor, neighborTurn, "inProgress")
	if !cr.WriterBusy(home, neighbor) {
		t.Fatal("exit released a neighboring writer")
	}
}
