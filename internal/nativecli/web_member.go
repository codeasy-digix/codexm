package nativecli

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/codeasy-digix/codexm/internal/catalog"
	"github.com/codeasy-digix/codexm/internal/config"
	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

const webMemberProfile = "codexm-web-member"
const webMemberSlot = ":web-member"

type webMemberPermissions struct {
	ApprovalPolicy          json.RawMessage
	ActivePermissionProfile *struct{ ID string }
}

var errWebMemberPermissions = errors.New("회원 채팅의 실행 권한을 확인할 수 없습니다.")

func webMemberRuntimeHome(c config.Config, account string) string {
	return filepath.Join(c.StateDir(), "web", "member-runtime", account)
}

func prepareWebMemberHome(c config.Config, account string) (string, error) {
	return prepareMemberHome(c, account, "")
}

func memberToolsHome(c config.Config, account, principal string) string {
	return filepath.Join(c.StateDir(), "web", "member-tools", account+"-"+principal)
}

func prepareMemberHome(c config.Config, account, toolMember string) (string, error) {
	home := webMemberRuntimeHome(c, account)
	if toolMember != "" {
		if !webMemberID.MatchString(toolMember) || account == "default" || !config.Nickname.MatchString(account) {
			return "", errWebMemberPermissions
		}
		home = memberToolsHome(c, account, toolMember)
	}
	shared := config.Expand(c.Runtime.SharedCodexHome)
	login := shared
	if account != "default" {
		login = filepath.Join(config.Expand(c.Runtime.AccountsDir), account)
	}
	if err := os.MkdirAll(home, 0700); err != nil {
		return "", err
	}
	if fi, err := os.Lstat(home); err != nil || !fi.IsDir() || fi.Mode().Perm()&0077 != 0 {
		return "", errWebMemberPermissions
	}
	link := func(dst, src string) error {
		path := filepath.Join(home, dst)
		if existing, err := os.Readlink(path); err == nil && existing == src {
			return nil
		}
		return os.Symlink(src, path)
	}
	// Share the storage used by the official index, writer arbitration and
	// selected login. The member server has its own config, skills and global
	// instructions. Link the auth lock as well as the file so refreshes use
	// the original credential document and serialization.
	for _, name := range []string{"sessions", "archived_sessions", "thread-writer-locks", "attachments"} {
		src := filepath.Join(shared, name)
		if err := os.MkdirAll(src, 0700); err != nil {
			return "", err
		}
		if err := link(name, src); err != nil {
			return "", err
		}
	}
	for _, name := range []string{"auth.json", "auth.lock"} {
		if err := link(name, filepath.Join(login, name)); err != nil {
			return "", err
		}
	}
	return home, nil
}

func (c *webConnection) rememberMember(thread, member string) {
	if member == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.memberThreads == nil {
		c.memberThreads = make(map[string]string)
	}
	c.memberThreads[thread] = member
}

func (c *webConnection) memberVerified(thread, member string) bool {
	if member == "" {
		return true
	}
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.memberThreads[thread] == member
}

func (w *WebChat) verifyMemberWriter(thread string, owner *webInputOwner) error {
	member, err := webThreadMember(w.c, thread)
	if err != nil {
		return err
	}
	if member != "" && (owner == nil || !owner.web.memberVerified(thread, member)) {
		return errWebMemberPermissions
	}
	return nil
}

func (p webMemberPermissions) verified(member string) bool {
	restricted := p.ActivePermissionProfile != nil && p.ActivePermissionProfile.ID == webMemberProfile
	if member == "" {
		return !restricted
	}
	return restricted && string(p.ApprovalPolicy) == `"never"`
}

func savedMemberProfileRejected(err error) bool {
	var rpc *cr.RPCError
	return errors.As(err, &rpc) && rpc.Code == -32600 &&
		strings.Contains(rpc.Message, "Could not load saved permission profile `"+webMemberProfile+"`")
}

// Resolve the operator's own policy from the selected official server, never
// from browser parameters, member settings or the previous turn's approvals.
func (w *WebChat) adminResumeArgs(ctx context.Context, c *webConnection, id string, args map[string]any) error {
	if c.memberRuntime || assignedProject(ctx) != nil || args["threadId"] != id {
		return errWebMemberPermissions
	}
	home := config.Expand(w.c.Runtime.SharedCodexHome)
	thread, err := catalog.Lookup(ctx, home, id)
	if err != nil {
		return err
	}
	var settings struct {
		Config struct {
			Profile  string          `json:"default_permissions"`
			Sandbox  string          `json:"sandbox_mode"`
			Approval json.RawMessage `json:"approval_policy"`
		}
	}
	if err := c.client.Call(ctx, "config/read", map[string]any{"cwd": thread.Cwd}, &settings); err != nil {
		return err
	}
	policy := settings.Config
	switch {
	case policy.Profile == webMemberProfile:
		return errWebMemberPermissions
	case policy.Profile != "":
		args["permissions"] = policy.Profile
	case policy.Sandbox != "":
		args["sandbox"] = policy.Sandbox
	default:
		// No configured sandbox: never infer write access from the member.
		args["sandbox"] = "read-only"
	}
	args["approvalPolicy"] = "on-request"
	if len(policy.Approval) != 0 && string(policy.Approval) != "null" {
		args["approvalPolicy"] = policy.Approval
	}
	if err := w.verifyLogin(ctx, c); err != nil {
		return err
	}
	if cr.WriterBusy(home, id) {
		return errWebAccountBusy
	}
	return w.verifyOwner(ctx, c, id, false)
}

func (w *WebChat) memberThreadArgs(ctx context.Context, c *webConnection, member string, args map[string]any) error {
	if member == "" {
		return nil
	}
	if !w.webOnly || !c.memberRuntime || !webMemberID.MatchString(member) {
		return errWebMemberPermissions
	}
	cwd := filepath.Join(w.c.StateDir(), "web", "member-work", member)
	grant := assignedProject(ctx)
	if c.toolMember != grant.toolMember() {
		return errWebMemberPermissions
	}
	if grant != nil {
		if member != grant.principal || args["threadId"] != grant.Thread || c.account != grant.executionAccount() {
			return errWebMemberPermissions
		}
		cwd = grant.Workspace
	} else if err := os.MkdirAll(cwd, 0700); err != nil {
		return err
	}
	tools := c.toolMember != ""
	workspaceTools := grant != nil && grant.WorkspaceTools
	// Thread-level overrides keep the official member runtime from inheriting
	// the owner's tools, hooks or instructions.
	var settings struct {
		Config struct {
			MCP map[string]json.RawMessage `json:"mcp_servers"`
		}
		Layers []struct {
			Name   struct{ Type, File string }
			Config struct {
				MCP map[string]json.RawMessage `json:"mcp_servers"`
			}
		}
	}
	if err := c.client.Call(ctx, "config/read", map[string]any{"cwd": cwd, "includeLayers": true}, &settings); err != nil {
		return errWebMemberPermissions
	}
	disabled := make(map[string]any)
	disable := func(names map[string]json.RawMessage) {
		for name := range names {
			disabled[name] = map[string]bool{"enabled": false}
		}
	}
	// Only an operator-managed MCP server from the isolated tool home is
	// eligible. Project or host configuration cannot add a local command.
	var home string
	disable(settings.Config.MCP)
	if tools {
		var err error
		home, err = filepath.EvalSymlinks(memberToolsHome(w.c, c.account, c.toolMember))
		if err != nil {
			return errWebMemberPermissions
		}
		for _, layer := range settings.Layers {
			if layer.Name.Type == "user" && layer.Name.File == filepath.Join(home, "config.toml") {
				for name := range layer.Config.MCP {
					delete(disabled, name)
				}
			}
		}
	}
	for _, layer := range settings.Layers {
		if !tools || layer.Name.Type != "user" || layer.Name.File != filepath.Join(home, "config.toml") {
			disable(layer.Config.MCP)
		}
	}
	fs := map[string]string{":minimal": "read", cwd: "read"}
	if grant != nil {
		fs = grant.filesystem(webUploadDirectory(w.c, grant.Thread))
	}
	search := "disabled"
	if tools {
		search = "live"
		fs[filepath.Join(home, "skills")] = "read"
		fs[filepath.Join(home, "plugins", "cache")] = "read"
	}
	args["cwd"], args["permissions"], args["approvalPolicy"] = cwd, webMemberProfile, "never"
	args["config"] = map[string]any{
		// The native server also reloads this configuration while resolving
		// workspace requirements. Keep its default bound to the same profile.
		"default_permissions":         webMemberProfile,
		"project_doc_max_bytes":       0,
		"include_environment_context": false,
		"web_search":                  search,
		"shell_environment_policy":    map[string]any{"inherit": "none", "set": map[string]string{"PATH": "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin"}},
		"skills":                      map[string]bool{"include_instructions": tools},
		"mcp_servers":                 disabled,
		"features": map[string]bool{
			"apps": tools, "plugins": tools, "computer_use": false, "hooks": false, "goals": false,
			"shell_tool": grant != nil, "unified_exec": grant != nil, "view_image": false,
			"multi_agent": false, "multi_agent_v2": false, "memories": false,
			"code_mode": workspaceTools, "code_mode_host": workspaceTools, "request_permissions_tool": false,
		},
		"permissions": map[string]any{
			webMemberProfile: map[string]any{
				"filesystem": fs,
				"network":    map[string]bool{"enabled": tools},
			},
		},
	}
	return nil
}
