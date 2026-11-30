package nativecli

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/codeasy-digix/codexm/internal/catalog"
	"github.com/codeasy-digix/codexm/internal/config"
)

const webPrimaryUser = "owner"

var webMemberID = regexp.MustCompile(`^[0-9a-f]{64}$`)

func webThreadOwnerPath(c config.Config, thread string) string {
	return filepath.Join(c.StateDir(), "web", "ownership-v1", strings.ToLower(thread))
}

func keepWebThreadOwner(c config.Config, thread, principal string) error {
	if principal == "" {
		return nil // Trusted local bridges without a web browser identity.
	}
	if !threadID.MatchString(thread) || (principal != webPrimaryUser && !webMemberID.MatchString(principal)) {
		return errors.New("invalid web chat ownership")
	}
	path := webThreadOwnerPath(c, thread)
	if prior, err := os.ReadFile(path); !os.IsNotExist(err) {
		if err == nil && string(prior) == principal {
			return nil
		}
		return errors.New("채팅 소유권을 기록할 수 없습니다.")
	}
	return config.AtomicWrite(path, []byte(principal), 0600)
}

func webThreadMember(c config.Config, thread string) (string, error) {
	if !threadID.MatchString(thread) {
		return "", errors.New("invalid thread ID")
	}
	raw, err := os.ReadFile(webThreadOwnerPath(c, thread))
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	owner := string(raw)
	if owner == webPrimaryUser {
		return "", nil
	}
	if !webMemberID.MatchString(owner) {
		return "", errors.New("채팅 소유권을 읽을 수 없습니다.")
	}
	return owner, nil
}

func (w *WebChat) legacyThreadIDs(ctx context.Context) ([]string, error) {
	list, err := catalog.Read(ctx, config.Expand(w.c.Runtime.SharedCodexHome))
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(list.Sessions))
	for _, entry := range list.Sessions {
		if threadID.MatchString(entry.ID) {
			ids = append(ids, strings.ToLower(entry.ID))
		}
	}
	return ids, nil
}

func nativeOwnerChat(c config.Config, entry catalog.Entry) bool {
	// An app-server can use the generic CLI originator with a vscode source.
	// Match the native client and source together so that never grants access.
	var local bool
	switch entry.Originator {
	case "Codex Desktop", "codex-tui":
		local = entry.Source == "cli" || entry.Source == "vscode"
	case "codex_vscode":
		local = entry.Source == "vscode"
	case "codex_cli_rs":
		local = entry.Source == "cli"
	case "codex_exec":
		local = entry.Source == "exec"
	}
	if !local {
		return false
	}
	memberRoot := filepath.Join(c.StateDir(), "web", "member-work")
	relative, err := filepath.Rel(memberRoot, entry.Cwd)
	return err == nil && !filepath.IsLocal(relative)
}
