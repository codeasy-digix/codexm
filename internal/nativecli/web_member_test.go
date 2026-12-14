package nativecli

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/codeasy-digix/codexm/internal/accounts"
	"github.com/codeasy-digix/codexm/internal/config"
	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

func TestWebMemberOfficialPermissions(t *testing.T) {
	f := newGUIControlFixture(t, "stdio")
	t.Setenv("CODEXM_GUI_FIXTURE_KEY", "fixture-web-member")
	const ownerInstructions = "FIXTURE_PRIVATE_OWNER_INSTRUCTIONS"
	if err := os.WriteFile(filepath.Join(f.c.Runtime.SharedCodexHome, "AGENTS.md"), []byte(ownerInstructions), 0600); err != nil {
		t.Fatal(err)
	}
	settings, err := os.ReadFile(filepath.Join(f.c.Runtime.SharedCodexHome, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	home, err := prepareWebMemberHome(f.c, "default")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "config.toml"), settings, 0600); err != nil {
		t.Fatal(err)
	}
	w := NewWebChat(f.ctx, f.c)
	w.webOnly = true
	defer w.Close()
	call := webTestCall(t, w, f.ctx)
	member := strings.Repeat("a", 64)
	created, err := call("web.create", map[string]any{"web_principal": member, "cwd": f.cmd.Dir})
	if err != nil {
		t.Fatal("create a member chat:", err)
	}
	thread := created["thread"].(map[string]any)
	id := thread["id"].(string)
	wantCwd := filepath.Join(f.c.StateDir(), "web", "member-work", member)
	if thread["cwd"] != wantCwd {
		t.Fatalf("member used an unexpected working directory: %v", thread["cwd"])
	}
	if saved, err := webThreadMember(f.c, id); err != nil || saved != member {
		t.Fatal("member ownership was not saved before create returned", err)
	}
	if draft, err := call("web.thread", map[string]any{"thread_id": id}); err != nil || draft["id"] != id {
		t.Fatal("member draft could not be reopened by its address", err)
	}
	if _, err := call("web.send", map[string]any{"thread_id": id, "mode": "immediate", "text": "/goal forbidden"}); err == nil {
		t.Fatal("accepted a member goal via raw text")
	}
	send := func(marker string) {
		t.Helper()
		if _, err := call("web.send", map[string]any{"thread_id": id, "mode": "immediate", "text": marker}); err != nil {
			t.Fatal("send a member message:", err)
		}
		for until := time.Now().Add(10 * time.Second); time.Now().Before(until); time.Sleep(50 * time.Millisecond) {
			f.mu.Lock()
			bodies := append([]string(nil), f.bodies...)
			f.mu.Unlock()
			for _, body := range bodies {
				if !strings.Contains(body, marker) {
					continue
				}
				if strings.Contains(body, ownerInstructions) {
					t.Fatal("member model context contained the owner's instructions")
				}
				var request struct {
					Tools []struct {
						Type, Name string
						Tools      []struct{ Type, Name string }
					}
				}
				if err := json.Unmarshal([]byte(body), &request); err != nil {
					t.Fatal(err)
				}
				for _, tool := range request.Tools {
					if tool.Type == "namespace" && tool.Name == "message_user" && len(tool.Tools) == 1 &&
						tool.Tools[0].Type == "function" && tool.Tools[0].Name == "request_user_input" {
						continue // Newer runtimes put the same approved tool in a namespace.
					}
					if tool.Type != "function" || (tool.Name != "update_plan" && tool.Name != "request_user_input") {
						t.Errorf("member model context exposed a tool: %s %s %v", tool.Type, tool.Name, tool.Tools)
					}
				}
				return
			}
		}
		t.Fatal("member message did not reach the local fixture model")
	}
	send("MEMBER_FIRST_TURN")
	for until := time.Now().Add(10 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		history, err := call("web.history", map[string]any{"thread_id": id})
		if err == nil {
			turns := history["turns"].([]any)
			if len(turns) > 0 && turns[len(turns)-1].(map[string]any)["status"] == "completed" {
				break
			}
		}
		if time.Now().After(until) {
			t.Fatal("member turn did not complete", err)
		}
	}
	forked, err := call("web.fork", map[string]any{"thread_id": id, "web_principal": member})
	if err != nil {
		t.Fatal("fork a member chat:", err)
	}
	if saved, err := webThreadMember(f.c, forked["thread"].(map[string]any)["id"].(string)); err != nil || saved != member {
		t.Fatal("fork ownership was not persisted", err)
	}
	if _, err := call("web.exit", map[string]any{"thread_id": id}); err != nil {
		t.Fatal("unload a member chat:", err)
	}
	send("MEMBER_REOPENED_TURN")
}

func assignedProjectFixture(t *testing.T, policy string) (*guiControlFixture, *WebChat, func(string, any) (map[string]any, error), string, string, string) {
	t.Helper()
	f := webOnlyFixture(t)
	if _, err := accounts.SetNativeDefault(f.c, "alpha"); err != nil {
		t.Fatal(err)
	}
	home, err := prepareWebMemberHome(f.c, "beta")
	if err != nil {
		t.Fatal(err)
	}
	settings, err := os.ReadFile(filepath.Join(f.c.Runtime.SharedCodexHome, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "config.toml"), settings, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.c.Runtime.SharedCodexHome, "config.toml"), append([]byte(policy), settings...), 0600); err != nil {
		t.Fatal(err)
	}
	project, err := filepath.EvalSymlinks(f.cmd.Dir)
	if err != nil {
		t.Fatal(err)
	}
	w := NewWebChat(f.ctx, f.c)
	t.Cleanup(w.Close)
	call := webTestCall(t, w, f.ctx)
	create := func() string {
		t.Helper()
		got, err := call("web.create", map[string]any{"cwd": project})
		if err != nil {
			t.Fatal(err)
		}
		return got["thread"].(map[string]any)["id"].(string)
	}
	id, unrelated := create(), create()
	const username = "named-project-member"
	principal := fmt.Sprintf("%x", sha256.Sum256([]byte(username)))
	grant, _ := json.Marshal(webAssignment{Username: username, Thread: id, Workspace: project, Account: "beta"})
	if err := config.AtomicWrite(filepath.Join(f.c.StateDir(), "web", "assigned-members", principal+".json"), grant, 0600); err != nil {
		t.Fatal(err)
	}
	return f, w, call, id, unrelated, principal
}

func TestAssignedProjectUsesPinnedLoginAfterIdleWebHandoff(t *testing.T) {
	f, w, call, id, unrelated, principal := assignedProjectFixture(t, "sandbox_mode='workspace-write'\n")
	write := func(id, principal, account, mode, marker string) (map[string]any, error) {
		return call("web.send", map[string]any{"thread_id": id, "web_principal": principal, "account": account, "mode": mode, "text": marker})
	}
	started, err := write(id, "", "default", "immediate", "GUI_FIXTURE_ACTIVE_ASSIGNED_OWNER")
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-f.active:
	case <-f.ctx.Done():
		t.Fatal("the existing turn did not become active")
	}
	owner := w.connections["default"]
	if _, err := write(id, principal, "alpha", "immediate", "WRONG_LOGIN"); !errors.Is(err, errWebMemberPermissions) {
		t.Fatal("client account override was not denied", err)
	}
	if _, err := write(unrelated, principal, "default", "immediate", "WRONG_THREAD"); !errors.Is(err, errWebMemberPermissions) {
		t.Fatal("unassigned thread was not denied", err)
	}
	if _, err := write(id, principal, "default", "immediate", "MUST_NOT_STEER_ADMIN_TURN"); !errors.Is(err, errWebAssignedBusy) {
		t.Fatal("member could not wait for the admin's active turn", err)
	}
	if got, err := write(id, principal, "default", "queue", "PINNED_QUEUED_INPUT"); err != nil ||
		got["status"] != "accepted" || got["account"] != "beta" {
		t.Fatal("member queue did not use the assigned login", got, err)
	}
	if q, err := w.readOwnedQueue(id); err != nil || len(q) != 1 || q[0].Principal != principal || q[0].State != "pending" {
		t.Fatal("the member input did not wait durably", err)
	}
	if err := w.advanceOwnedQueue(f.ctx, id); err != nil {
		t.Fatal(err)
	}
	waitWebNativeTurn(t, f, owner, id, started["turn_id"].(string), "inProgress")
	q, err := w.readOwnedQueue(id)
	if err != nil || len(q) != 1 || q[0].Detail != "" {
		t.Fatal("waiting for the operator must not surface a queue error", q, err)
	}
	if err := w.pinQueueToAccount(id, q, owner); err != nil || q[0].State != "pending" || q[0].Account != "beta" {
		t.Fatal("changing the operator account must not hold a member input", q, err)
	}
	f.once.Do(func() { close(f.release) })
	waitWebNativeTurn(t, f, owner, id, started["turn_id"].(string), "completed")
	for until := time.Now().Add(15 * time.Second); ; time.Sleep(100 * time.Millisecond) {
		if err := w.advanceOwnedQueue(f.ctx, id); err != nil {
			t.Fatal(err)
		}
		q, err := w.readOwnedQueue(id)
		if err != nil {
			t.Fatal(err)
		}
		if len(q) == 0 {
			break
		}
		if q[0].State == "blocked" || time.Now().After(until) {
			t.Fatal("assigned input did not leave the queue:", q[0].State, q[0].Detail)
		}
	}
	assertFixtureModelLogin(t, f, "PINNED_QUEUED_INPUT", "beta")
	member := w.connections[webMemberSlot+":beta"]
	for until := time.Now().Add(12 * time.Second); ; time.Sleep(60 * time.Millisecond) {
		thread, _, err := member.client.Recent(f.ctx, id, 3, "")
		if err == nil && len(thread.Turns) >= 2 && thread.Turns[len(thread.Turns)-1].Status == "completed" &&
			thread.Status.Type == "idle" {
			break
		}
		if time.Now().After(until) {
			t.Fatal("the queued member turn did not finish", err)
		}
	}
	got, err := write(id, principal, "default", "immediate", "PINNED_DIRECT_INPUT")
	if err != nil || got["thread_id"] != id || got["status"] != "accepted" {
		t.Fatal("member could not directly work in the same conversation", got, err)
	}
	assertFixtureModelLogin(t, f, "PINNED_DIRECT_INPUT", "beta")
	waitWebNativeTurn(t, f, member, id, got["turn_id"].(string), "completed")
	back, err := write(id, "", "default", "immediate", "ADMIN_RETURN_INPUT")
	if err != nil || back["thread_id"] != id || back["status"] != "accepted" {
		t.Fatal("administrator could not return after the assigned member", back, err)
	}
	waitWebNativeTurn(t, f, owner, id, back["turn_id"].(string), "completed")
	assertFixtureModelLogin(t, f, "ADMIN_RETURN_INPUT", "alpha")
	loaded, err := webLoadedThreads(f.ctx, owner.client)
	if _, ok := loaded[unrelated]; !ok || err != nil {
		t.Fatal("handoff changed an unrelated web chat", err)
	}
	if accounts.LinkedNativeDefault(f.c) != "alpha" {
		t.Fatal("the native default was changed by the member")
	}
}

func TestAssignedProjectOperatorReclaimsActiveMember(t *testing.T) {
	f, w, call, id, _, principal := assignedProjectFixture(t, "default_permissions=':read-only'\n")
	send := func(who, account, mode, text string, switchAccount bool) map[string]any {
		t.Helper()
		result, err := call("web.send", map[string]any{"thread_id": id, "web_principal": who, "account": account,
			"mode": mode, "text": text, "switch_account": switchAccount})
		if err != nil || result["status"] != "accepted" {
			t.Fatal(text, result, err)
		}
		return result
	}
	admin := w.connections["default"]
	started := send(webPrimaryUser, "default", "immediate", "ADMIN_INITIAL", false)
	waitWebNativeTurn(t, f, admin, id, started["turn_id"].(string), "completed")
	active := send(principal, "default", "immediate", "GUI_FIXTURE_ACTIVE_ASSIGNED_MEMBER", false)
	assertFixtureModelLogin(t, f, "GUI_FIXTURE_ACTIVE_ASSIGNED_MEMBER", "beta")
	member := w.connections[webMemberSlot+":beta"]
	send(principal, "default", "queue", "MEMBER_WAITS", false)
	send(webPrimaryUser, "default", "queue", "ADMIN_WAITS", true)
	waitWebNativeTurn(t, f, member, id, active["turn_id"].(string), "inProgress")
	queue, err := w.readOwnedQueue(id)
	if err != nil || len(queue) != 2 || nextWebQueuedInput(queue) != 1 || queue[0].State != "pending" ||
		queue[0].Principal != principal || queue[0].Account != "beta" || queue[1].ResumeFrom != "" {
		t.Fatal("queuing across roles changed the running turn or the pinned member input", queue, err)
	}
	// The operator explicitly takes priority, even when selecting the same
	// Codex account as the restricted writer.
	back := send(webPrimaryUser, "beta", "immediate", "ADMIN_SAME_LOGIN", false)
	operator := w.connections["beta"]
	if back["mode"] != "start" || sameWebLogin(operator, member) {
		t.Fatal("the administrator reused the restricted writer", back)
	}
	waitWebNativeTurn(t, f, operator, id, active["turn_id"].(string), "interrupted")
	waitWebNativeTurn(t, f, operator, id, back["turn_id"].(string), "inProgress")
	f.once.Do(func() { close(f.release) })
	waitWebNativeTurn(t, f, operator, id, back["turn_id"].(string), "completed")
	if err := w.advanceOwnedQueue(f.ctx, id); err != nil {
		t.Fatal(err)
	}
	assertFixtureModelLogin(t, f, "ADMIN_WAITS", "alpha")
	if queue, err := w.readOwnedQueue(id); err != nil || len(queue) != 1 || queue[0].Principal != principal ||
		queue[0].State != "pending" || queue[0].Account != "beta" {
		t.Fatal("operator priority lost the pinned member input", queue, err)
	}
}

func TestSavedMemberProfileRejectionIsNarrow(t *testing.T) {
	message := "Could not load saved permission profile `" + webMemberProfile + "`: failed"
	if !savedMemberProfileRejected(&cr.RPCError{Code: -32600, Message: message}) {
		t.Fatal("did not recognize native member profile error")
	}
	for _, err := range []error{errors.New(message), &cr.RPCError{Code: -32603, Message: message},
		&cr.RPCError{Code: -32600, Message: strings.ReplaceAll(message, webMemberProfile, "other-profile")}} {
		if savedMemberProfileRejected(err) {
			t.Fatal("must not retry a different error", err)
		}
	}
}

func TestAssignedProjectNativeDelivery(t *testing.T) {
	f := newGUIControlFixture(t, "stdio")
	t.Setenv("CODEXM_GUI_FIXTURE_KEY", "fixture-assigned-project")
	project := filepath.Join(f.cmd.Dir, "assigned-project")
	if err := os.MkdirAll(project, 0700); err != nil {
		t.Fatal(err)
	}
	id := f.threadAt(project)
	f.start(id, "EXISTING_PROJECT")
	f.completed(id, 1)
	settings, err := os.ReadFile(filepath.Join(f.c.Runtime.SharedCodexHome, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	home, err := prepareWebMemberHome(f.c, "default")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "config.toml"), settings, 0600); err != nil {
		t.Fatal(err)
	}
	project, err = filepath.EvalSymlinks(project)
	if err != nil {
		t.Fatal(err)
	}
	name := "project-member"
	key := fmt.Sprintf("%x", sha256.Sum256([]byte(name)))
	grant, _ := json.Marshal(map[string]string{"username": name, "thread": id, "workspace": project})
	if err := config.AtomicWrite(filepath.Join(f.c.StateDir(), "web", "assigned-members", key+".json"), grant, 0600); err != nil {
		t.Fatal(err)
	}
	w := NewWebChat(f.ctx, f.c)
	w.webOnly = true
	defer w.Close()
	call := webTestCall(t, w, f.ctx)
	request := func(id, mode, text string) (map[string]any, error) {
		return call("web.send", map[string]any{"thread_id": id, "web_principal": key, "mode": mode, "text": text})
	}
	if _, err := request(id, "immediate", "MUST_NOT_REACH_OWNER"); err == nil {
		t.Fatal("sent to an unrestricted writer")
	}
	if _, err := request("aaaaaaaa-bbbb-4ccc-8ddd-000000000000", "immediate", "OUTSIDE"); err == nil {
		t.Fatal("accepted another thread")
	}
	if _, err := call("web.create", map[string]any{"web_principal": key}); err == nil {
		t.Fatal("created a second chat")
	}
	if got, err := request(id, "queue", "ASSIGNED_QUEUE"); err != nil || got["status"] != "accepted" {
		t.Fatal("queue while owner holds chat", got, err)
	}
	if err := f.client.Call(f.ctx, "thread/archive", map[string]any{"threadId": id}, nil); err != nil {
		t.Fatal(err)
	}
	if err := f.client.Call(f.ctx, "thread/unarchive", map[string]any{"threadId": id}, nil); err != nil {
		t.Fatal(err)
	}
	for until := time.Now().Add(15 * time.Second); ; time.Sleep(100 * time.Millisecond) {
		if err := w.advanceOwnedQueue(f.ctx, id); err != nil {
			t.Fatal(err)
		}
		q, err := w.readOwnedQueue(id)
		if err != nil {
			t.Fatal(err)
		}
		if len(q) == 0 {
			break
		}
		if time.Now().After(until) {
			t.Fatal("queue failed to dispatch", q[0].Detail)
		}
	}
	got, err := request(id, "immediate", "ASSIGNED_DIRECT")
	if err != nil || got["thread_id"] != id {
		t.Fatal("immediate delivery", got, err)
	}
	for until := time.Now().Add(10 * time.Second); ; time.Sleep(75 * time.Millisecond) {
		found := false
		f.mu.Lock()
		for _, body := range f.bodies {
			if !strings.Contains(body, "ASSIGNED_QUEUE") {
				continue
			}
			var req struct{ Tools []struct{ Name, Type string } }
			if json.Unmarshal([]byte(body), &req) != nil {
				continue
			}
			for _, tool := range req.Tools {
				if tool.Name == "exec_command" || tool.Name == "shell_command" || tool.Name == "shell" {
					found = true
				}
				if strings.HasPrefix(tool.Name, "mcp__") {
					f.mu.Unlock()
					t.Fatal("inherited operator MCP")
				}
			}
		}
		f.mu.Unlock()
		if found {
			break
		}
		if time.Now().After(until) {
			t.Fatal("no project execution tool reached fixture model")
		}
	}
	if owner, err := webThreadMember(w.c, id); err != nil || owner != "" {
		t.Fatal("original chat ownership changed", err)
	}
}
