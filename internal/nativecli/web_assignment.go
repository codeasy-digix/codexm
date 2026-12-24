package nativecli

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/codeasy-digix/codexm/internal/config"
)

// A project assignment grants access to an existing owner's conversation. It
// does not change native ownership. Background delivery reopens the current
// operator grant instead of inheriting permissions from the queue dispatcher.
type webAssignment struct {
	Username       string
	Thread         string
	Workspace      string
	Account        string `json:"codex_account,omitempty"`
	ExternalTools  bool   `json:"external_tools,omitempty"`
	WorkspaceTools bool   `json:"workspace_tools,omitempty"`
	principal      string
}

type webAssignmentKey struct{}

func assignedProject(ctx context.Context) *webAssignment {
	grant, _ := ctx.Value(webAssignmentKey{}).(*webAssignment)
	return grant
}

func readWebAssignment(c config.Config, principal string) (*webAssignment, error) {
	if !webMemberID.MatchString(principal) {
		return nil, nil
	}
	path := filepath.Join(c.StateDir(), "web", "assigned-members", principal+".json")
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return nil, errWebMemberPermissions
	}
	body, err := os.ReadFile(path)
	var grant webAssignment
	if err != nil || json.Unmarshal(body, &grant) != nil {
		return nil, errWebMemberPermissions
	}
	hash := sha256.Sum256([]byte(strings.ToLower(grant.Username)))
	if hex.EncodeToString(hash[:]) != principal || !threadID.MatchString(grant.Thread) || !filepath.IsAbs(grant.Workspace) {
		return nil, errWebMemberPermissions
	}
	if grant.Account != "" && (!config.Nickname.MatchString(grant.Account) || grant.Account == "default") {
		return nil, errWebMemberPermissions
	}
	if (grant.ExternalTools && grant.Account == "") || (grant.WorkspaceTools && !grant.ExternalTools) {
		return nil, errWebMemberPermissions
	}
	canonical, err := filepath.EvalSymlinks(grant.Workspace)
	if err != nil || canonical != grant.Workspace {
		return nil, errWebMemberPermissions
	}
	grant.principal = principal
	return &grant, nil
}

func (g *webAssignment) permits(method string, p webParams) bool {
	if (p.Account != "" && p.Account != "default") || p.SwitchAccount || p.GUIHandoff || p.Goal || p.Plan || (len(p.SkillIDs) != 0 && (method != "web.send" || !g.ExternalTools)) {
		return false
	}
	if method == "web.models" && p.Thread == "" {
		return true
	}
	if p.Thread != g.Thread {
		return false
	}
	switch method {
	case "web.thread", "web.history", "web.items", "web.item", "web.pending", "web.activity", "web.artifact", "web.artifacts", "web.models", "web.interrupt", "web.resume", "web.sendStatus":
		return true
	case "web.skills":
		return g.ExternalTools
	case "web.send":
		return p.Mode == "immediate" || p.Mode == "steer" || p.Mode == "queue"
	case "web.queueCancel", "web.queueUpdate":
		return strings.HasPrefix(p.Queued, webQueueID)
	}
	return false
}

func (g *webAssignment) toolMember() string {
	if g != nil && g.ExternalTools && g.Account != "" {
		return g.principal
	}
	return ""
}

func (g *webAssignment) binding() string {
	binding := g.principal + ":" + g.toolMember() + ":" + g.Workspace
	if g.WorkspaceTools {
		binding += ":workspace-tools"
	}
	return binding
}

func (g *webAssignment) executionAccount() string {
	if g.Account == "" {
		return "default"
	}
	return g.Account
}

func (g *webAssignment) verifiedConnection(id string, c *webConnection) bool {
	return id == g.Thread && c != nil && c.memberRuntime &&
		c.account == g.executionAccount() && c.toolMember == g.toolMember() && c.memberVerified(id, g.binding())
}

func (g *webAssignment) ownsWriter(id string, owner *webInputOwner) bool {
	return g == nil || (owner != nil && g.verifiedConnection(id, owner.web))
}

// System binaries remain readable through the native minimal profile. The
// project, its local configuration and thread uploads have explicit rules.
func (g *webAssignment) filesystem(uploads string) map[string]string {
	fs := map[string]string{":minimal": "read", g.Workspace: "write", uploads: "read"}
	for _, path := range []string{".git", ".codex", ".env", ".env.*", ".npmrc", "private", ".meteor/local"} {
		fs[filepath.Join(g.Workspace, path)] = "none"
	}
	if g.WorkspaceTools {
		fs[filepath.Join(g.Workspace, ".git")] = "read"
		delete(fs, filepath.Join(g.Workspace, "private"))
		fs[filepath.Join(g.Workspace, "private", "reports")] = "none"
		// Git and the project test commands use binaries and libraries from the
		// macOS developer tools and Homebrew. Their settings and data stay outside
		// the profile, apart from the system OpenSSL configuration and CA bundle.
		for _, path := range []string{
			"/Library/Developer/CommandLineTools",
			"/opt/homebrew/bin", "/opt/homebrew/Cellar", "/opt/homebrew/lib", "/opt/homebrew/opt",
			"/opt/homebrew/etc/openssl@4/openssl.cnf", "/opt/homebrew/etc/ca-certificates/cert.pem",
		} {
			if _, err := os.Stat(path); err == nil {
				fs[path] = "read"
			}
		}
	}
	return fs
}

// Native threads can retain the old path after a project moves. Only resolve
// the thread's path, never the operator's grant. Pin subsequent reads to the
// approved directory so a redirect of the old link cannot change their root.
func (g *webAssignment) workspaceForThread(thread, cwd string) string {
	if g == nil {
		return cwd
	}
	if thread != g.Thread || !filepath.IsAbs(cwd) {
		return ""
	}
	root, err := filepath.EvalSymlinks(cwd)
	if err != nil || root != g.Workspace {
		return ""
	}
	return g.Workspace
}

func (g *webAssignment) permitsArtifact(f storedArtifact, cwd string) bool {
	if g == nil {
		return true
	}
	switch f.Source {
	case "workspace":
		return cwd == g.Workspace && artifactPath(f.Path) && f.Path != "private" && !strings.HasPrefix(f.Path, "private/")
	case "generated", "account-generated", "visualization", "upload", "inline":
		return true // Registered in this exact thread's manifest.
	}
	return false
}
