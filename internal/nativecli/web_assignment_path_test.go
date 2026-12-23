package nativecli

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/codeasy-digix/codexm/internal/config"
)

func TestAssignedProjectMovedArtifacts(t *testing.T) {
	f := newGUIControlFixture(t, "stdio")
	t.Setenv("CODEXM_GUI_FIXTURE_KEY", "fixture-assigned-project")
	old := filepath.Join(f.cmd.Dir, "original")
	current := filepath.Join(f.cmd.Dir, "relocated")
	if err := os.Mkdir(old, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "result.txt"), []byte("assigned"), 0600); err != nil {
		t.Fatal(err)
	}
	id := f.threadAt(old)
	f.start(id, "EXISTING_PROJECT")
	f.completed(id, 1)
	w := NewWebChat(f.ctx, f.c)
	w.webOnly = true
	defer w.Close()
	params := webParams{Thread: id, FilePath: "result.txt", Artifact: artifactKey("workspace", "result.txt")}
	if _, err := w.artifacts(f.ctx, "web.artifactRegister", params); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(old, current); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(current, old); err != nil {
		t.Fatal(err)
	}
	const name = "assigned-reader"
	principal := fmt.Sprintf("%x", sha256.Sum256([]byte(name)))
	save := func(path string) (*webAssignment, error) {
		t.Helper()
		body, err := json.Marshal(webAssignment{Username: name, Thread: id, Workspace: path})
		if err != nil {
			t.Fatal(err)
		}
		if err := config.AtomicWrite(filepath.Join(f.c.StateDir(), "web", "assigned-members", principal+".json"), body, 0600); err != nil {
			t.Fatal(err)
		}
		return readWebAssignment(f.c, principal)
	}
	if _, err := save(old); !errors.Is(err, errWebMemberPermissions) {
		t.Fatal("a grant must not follow a symlink", err)
	}
	root, err := filepath.EvalSymlinks(current)
	if err != nil {
		t.Fatal(err)
	}
	grant, err := save(root)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.WithValue(f.ctx, webAssignmentKey{}, grant)
	lookup := func(allowed bool) {
		t.Helper()
		file, err := w.artifacts(ctx, "web.artifact", params)
		if err != nil || (file != nil) != allowed {
			t.Fatalf("unexpected project file access, want %v, error %v", allowed, err)
		}
		list, err := w.artifacts(ctx, "web.artifacts", params)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, file := range list.([]storedArtifact) {
			found = found || file.ID == params.Artifact
		}
		if found != allowed {
			t.Fatal("file listing and download disagree")
		}
	}
	lookup(true)
	if err := os.Remove(old); err != nil {
		t.Fatal(err)
	}
	lookup(false)
	if err := os.Symlink(t.TempDir(), old); err != nil {
		t.Fatal(err)
	}
	lookup(false)
}
