package nativecli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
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
