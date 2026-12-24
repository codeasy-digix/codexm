package nativecli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/codeasy-digix/codexm/internal/config"
)

func TestAssignedToolScope(t *testing.T) {
	g := &webAssignment{Thread: "assigned", Workspace: "/project", Account: "runner", principal: strings.Repeat("a", 64)}
	original := g.binding()
	p := webParams{Thread: g.Thread, Mode: "immediate", SkillIDs: []string{"id"}}
	if g.permits("web.send", p) || g.permits("web.skills", webParams{Thread: g.Thread}) {
		t.Fatal("a pinned login is not a tool grant")
	}
	g.ExternalTools = true
	if g.binding() == original || !g.permits("web.send", p) || !g.permits("web.skills", webParams{Thread: g.Thread}) {
		t.Fatal("explicit grant did not allow skill selection")
	}
	for _, bad := range []webParams{{Thread: "other"}, {Thread: g.Thread, Goal: true}, {Thread: g.Thread, GUIHandoff: true}, {Thread: g.Thread, SwitchAccount: true}, {Thread: g.Thread, Account: "runner"}, {Thread: g.Thread, Plan: true}} {
		bad.Mode = "immediate"
		if g.permits("web.send", bad) || g.permits("web.skills", bad) {
			t.Fatal("scope widened")
		}
	}
	if g.permits("web.create", p) || g.permits("web.exit", webParams{Thread: g.Thread}) {
		t.Fatal("extra method granted")
	}
	for _, name := range []string{".env", ".env.*", ".git", "private", ".codex", ".npmrc", ".meteor/local"} {
		if g.filesystem("/uploads")[filepath.Join(g.Workspace, name)] != "none" {
			t.Fatal("lost filesystem deny", name)
		}
	}
	binding := g.binding()
	g.WorkspaceTools = true
	fs := g.filesystem("/uploads")
	if g.binding() == binding || fs["/project"] != "write" || fs["/project/.git"] != "read" ||
		fs["/project/private"] == "none" || fs["/project/private/reports"] != "none" || fs["/project/.env"] != "none" {
		t.Fatal("incorrect workspace tools scope")
	}
}

func TestAssignedExternalToolsOfficial(t *testing.T) {
	f, w, call, id, unrelated, principal := assignedProjectFixture(t, "sandbox_mode='workspace-write'\n")
	owner, err := call("web.send", map[string]any{"thread_id": id, "mode": "immediate", "text": "OWNER_INITIAL"})
	if err != nil {
		t.Fatal(err)
	}
	waitWebNativeTurn(t, f, w.connections["default"], id, owner["turn_id"].(string), "completed")
	grant, err := readWebAssignment(f.c, principal)
	if err != nil || grant == nil {
		t.Fatal(err)
	}
	skills := func(thread string) (any, error) {
		params, _ := json.Marshal(map[string]any{"thread_id": thread, "web_principal": principal, "external_tools": true})
		return w.Dispatch(f.ctx, Request{Version: 1, Method: "web.skills", Params: params})
	}
	if _, err := skills(id); !errors.Is(err, errWebMemberPermissions) {
		t.Fatal("client authorized itself", err)
	}
	home, err := prepareMemberHome(f.c, grant.Account, principal)
	if err != nil {
		t.Fatal(err)
	}
	settings, err := os.ReadFile(filepath.Join(webMemberRuntimeHome(f.c, grant.Account), "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "config.toml"), settings, 0600); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(home, "skills", "proof")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("---\nname: proof\ndescription: Local test only.\n---\n\nASSIGNED_SKILL_PROOF\n"), 0600); err != nil {
		t.Fatal(err)
	}
	grant.ExternalTools = true
	data, _ := json.Marshal(grant)
	if err := config.AtomicWrite(filepath.Join(f.c.StateDir(), "web", "assigned-members", principal+".json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := skills(unrelated); !errors.Is(err, errWebMemberPermissions) {
		t.Fatal("opened unrelated chat", err)
	}
	got, err := skills(id)
	if err != nil {
		t.Fatal("list member skills", err)
	}
	var skillID string
	for _, s := range got.([]webSkill) {
		if s.Name == "proof" {
			skillID = s.ID
		}
	}
	if skillID == "" {
		t.Fatal("missing tool-home skill")
	}
	c := w.connections[webMemberSlot+":beta:tools:"+principal]
	if c == nil || !c.memberRuntime || c.toolMember != principal {
		t.Fatal("member tools used a shared runtime")
	}
	args := map[string]any{"threadId": id}
	ctx := context.WithValue(f.ctx, webAssignmentKey{}, grant)
	if err := w.memberThreadArgs(ctx, c, principal, args); err != nil {
		t.Fatal(err)
	}
	cfg := args["config"].(map[string]any)
	features := cfg["features"].(map[string]bool)
	profile := cfg["permissions"].(map[string]any)[webMemberProfile].(map[string]any)
	if !profile["network"].(map[string]bool)["enabled"] || cfg["web_search"] != "live" ||
		!cfg["skills"].(map[string]bool)["include_instructions"] || !features["apps"] || !features["plugins"] ||
		features["computer_use"] || features["hooks"] || features["multi_agent"] || args["cwd"] != grant.Workspace {
		t.Fatal("incorrect scoped external-tool policy")
	}
	send := func(skill string) (map[string]any, error) {
		return call("web.send", map[string]any{"thread_id": id, "web_principal": principal, "mode": "immediate", "text": "MEMBER_BROWSER_TOOL_TEST", "skills": []string{skill}})
	}
	if _, err := send("not-listed"); err == nil {
		t.Fatal("accepted a forged skill")
	}
	result, err := send(skillID)
	if err != nil {
		t.Fatal("member skill delivery", err)
	}
	waitWebNativeTurn(t, f, c, id, result["turn_id"].(string), "completed")
	assertFixtureModelLogin(t, f, "MEMBER_BROWSER_TOOL_TEST", "beta")
	f.mu.Lock()
	body := f.bodies[len(f.bodies)-1]
	f.mu.Unlock()
	var request struct {
		Tools []struct {
			Type, Name string
			Enabled    *bool `json:"external_web_access"`
		}
	}
	if err := json.Unmarshal([]byte(body), &request); err != nil {
		t.Fatal(err)
	}
	var search bool
	for _, tool := range request.Tools {
		if strings.HasPrefix(tool.Type, "web_search") && (tool.Enabled == nil || *tool.Enabled) {
			search = true
		}
	}
	if !search || !strings.Contains(body, "ASSIGNED_SKILL_PROOF") {
		t.Fatalf("search=%v selected skill=%v, tools=%v", search, strings.Contains(body, "ASSIGNED_SKILL_PROOF"), request.Tools)
	}
	grant.ExternalTools = false
	data, _ = json.Marshal(grant)
	if err := config.AtomicWrite(filepath.Join(f.c.StateDir(), "web", "assigned-members", principal+".json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := send(skillID); !errors.Is(err, errWebMemberPermissions) {
		t.Fatal("accepted skill after revocation", err)
	}
	if grant.verifiedConnection(id, c) {
		t.Fatal("kept using a tool-enabled writer after revocation")
	}
}

func TestAssignedWorkspaceToolsOfficial(t *testing.T) {
	f, w, call, id, _, principal := assignedProjectFixture(t, "sandbox_mode='workspace-write'\n")
	owner, err := call("web.send", map[string]any{"thread_id": id, "mode": "immediate", "text": "OWNER_INITIAL"})
	if err != nil {
		t.Fatal(err)
	}
	waitWebNativeTurn(t, f, w.connections["default"], id, owner["turn_id"].(string), "completed")
	grant, err := readWebAssignment(f.c, principal)
	if err != nil || grant == nil {
		t.Fatal(err)
	}
	home, err := prepareMemberHome(f.c, grant.Account, principal)
	if err != nil {
		t.Fatal(err)
	}
	settings, err := os.ReadFile(filepath.Join(webMemberRuntimeHome(f.c, grant.Account), "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	// The actual opt-in must override a disabled feature in the member home.
	settings = append(settings, []byte("code_mode_host=false\n")...)
	if err := os.WriteFile(filepath.Join(home, "config.toml"), settings, 0600); err != nil {
		t.Fatal(err)
	}
	grant.ExternalTools, grant.WorkspaceTools = true, true
	data, _ := json.Marshal(grant)
	if err := config.AtomicWrite(filepath.Join(f.c.StateDir(), "web", "assigned-members", principal+".json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(grant.Workspace, "docs"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(grant.Workspace, "docs", "Manual.md"), []byte("manual contents"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(grant.Workspace, ".env"), []byte("fixture secret"), 0600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "unassigned")
	if err := os.WriteFile(outside, []byte("other project"), 0600); err != nil {
		t.Fatal(err)
	}
	command := fmt.Sprintf("set -eu\n/bin/cat docs/Manual.md\nif /bin/cat .env >/dev/null 2>&1 || /bin/cat '%s' >/dev/null 2>&1; then exit 1; fi\nprintf 'workspace write verified' > docs/workspace-tool-check", outside)
	args, _ := json.Marshal(map[string]any{"cmd": command, "workdir": grant.Workspace, "max_output_tokens": 1000})
	f.mu.Lock()
	f.codeModeFixture = "text(await tools.exec_command(" + string(args) + "))"
	f.mu.Unlock()
	result, err := call("web.send", map[string]any{
		"thread_id": id, "web_principal": principal, "mode": "immediate", "text": "WEB_WORKSPACE_CODE_TEST",
	})
	if err != nil {
		t.Fatal(err)
	}
	c := w.connections[webMemberSlot+":"+grant.Account+":tools:"+principal+":workspace"]
	if c == nil {
		t.Fatal("workspace tools did not get an isolated connection")
	}
	waitWebNativeTurn(t, f, c, id, result["turn_id"].(string), "completed")
	assertFixtureModelLogin(t, f, "WEB_WORKSPACE_CODE_TEST", grant.Account)
	check, err := os.ReadFile(filepath.Join(grant.Workspace, "docs", "workspace-tool-check"))
	if err != nil || string(check) != "workspace write verified" {
		f.mu.Lock()
		defer f.mu.Unlock()
		expected := false
		for _, request := range f.bodies {
			if strings.Contains(request, "manual contents") {
				expected = true
			}
		}
		t.Fatalf("sandboxed workspace write not verified, manual read=%v: %v", expected, err)
	}
}
