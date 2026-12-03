package nativecli

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"

	"github.com/codeasy-digix/codexm/internal/catalog"
	"github.com/codeasy-digix/codexm/internal/config"
)

// CreateAppChat only starts a native chat and names it. Codex materializes a
// named chat even before its first turn, so the web catalog can read it after
// this command's app-server exits.
func CreateAppChat(ctx context.Context, c config.Config, directory string) (string, error) {
	absolute, err := filepath.Abs(directory)
	if err != nil {
		return "", err
	}
	cwd, err := webDirectory(absolute)
	if err != nil {
		return "", err
	}
	// The web service takes its one-time inventory before assigning any explicit
	// owners. Do not publish the first ownership record ahead of that snapshot.
	ownership := filepath.Join(c.StateDir(), "web", "ownership-v1")
	inventory, err := os.Lstat(filepath.Join(ownership, "legacy.json"))
	if os.IsNotExist(err) {
		return "", errors.New("start codexm web once before creating a web chat from the terminal")
	}
	if err != nil {
		return "", err
	}
	if !inventory.Mode().IsRegular() {
		return "", errors.New("the CodexM Web ownership inventory is invalid")
	}

	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	web := NewWebChat(ctx, c)
	defer web.Close()
	connection, err := web.connection(ctx, "default")
	if err != nil {
		return "", err
	}
	defer web.releaseConnection(connection)
	if web.loginChanged(connection) {
		return "", errWebLoginDraining
	}
	thread, err := web.createWebThread(ctx, connection, cwd, "", "")
	if err != nil {
		return "", err
	}
	if !threadID.MatchString(thread.ID) {
		return "", errors.New("Codex returned an invalid chat ID")
	}

	name := strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, filepath.Base(cwd)))
	if name == "" || len(name) > 200 {
		name = "New chat"
	}
	if err := callWebInput(ctx, connection.client, "thread/name/set", map[string]string{"threadId": thread.ID, "name": name}, nil); err != nil {
		return "", fmt.Errorf("chat %s was created, but saving its name failed: %w", thread.ID, err)
	}
	entry, err := catalog.Lookup(ctx, config.Expand(c.Runtime.SharedCodexHome), thread.ID)
	if err != nil {
		return "", fmt.Errorf("could not confirm chat %s in the native catalog: %w", thread.ID, err)
	}
	if entry.EmptyDraft() || entry.Title != name || entry.Cwd != cwd {
		return "", fmt.Errorf("could not confirm the name and directory of chat %s in the native catalog", thread.ID)
	}
	if err := keepWebThreadOwner(c, thread.ID, webPrimaryUser); err != nil {
		return "", fmt.Errorf("could not add chat %s to CodexM Web: %w", thread.ID, err)
	}
	// This private signal accelerates the web catalog's normal refresh.
	_ = config.AtomicWrite(filepath.Join(ownership, "app-chat-created"), []byte(thread.ID), 0600)
	return thread.ID, nil
}
