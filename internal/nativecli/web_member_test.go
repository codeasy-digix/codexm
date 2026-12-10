package nativecli

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/codeasy-digix/codexm/internal/config"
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
					Tools []struct{ Type, Name string }
				}
				if err := json.Unmarshal([]byte(body), &request); err != nil {
					t.Fatal(err)
				}
				for _, tool := range request.Tools {
					if tool.Type != "function" || (tool.Name != "update_plan" && tool.Name != "request_user_input") {
						t.Errorf("member model context exposed a tool: %s %s", tool.Type, tool.Name)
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
