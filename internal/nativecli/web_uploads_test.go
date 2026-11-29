package nativecli

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/codeasy-digix/codexm/internal/config"
)

func stageTestUpload(t *testing.T, c config.Config, thread, name string, data []byte) (string, string) {
	t.Helper()
	key := sha256.Sum256([]byte(name))
	id := fmt.Sprintf("%x", key[:16])
	path := filepath.Join(webUploadDirectory(c, thread), id, name)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return id, path
}

func stageTestImage(t *testing.T, c config.Config, thread string) (string, string) {
	t.Helper()
	png, err := base64.StdEncoding.DecodeString(artifactPreviewPNG)
	if err != nil {
		t.Fatal(err)
	}
	return stageTestUpload(t, c, thread, "fixture-image.png", png)
}

func TestWebUploadURLsRequireFilesInTheSelectedThread(t *testing.T) {
	ctx := context.Background()
	var cfg config.Config
	cfg.Storage.StateDir = t.TempDir()
	const from = "01234567-89ab-cdef-0123-456789abcdef"
	const to = "01234567-89ab-cdef-0123-456789abcdea"
	image, original := stageTestImage(t, cfg, from)
	w := NewWebChat(ctx, cfg)
	defer w.Close()
	for _, p := range []webParams{
		{Thread: from, UploadIDs: []string{image, image}},
		{Thread: from, UploadIDs: []string{"../" + image}},
		{Thread: to, UploadIDs: []string{image}},
	} {
		if err := w.prepareUploads(&p); err == nil {
			t.Fatal("unverified upload accepted")
		}
	}
	const alias = "10000000000000000000000000000000"
	if err := os.Symlink(filepath.Dir(original), filepath.Join(webUploadDirectory(cfg, from), alias)); err != nil {
		t.Fatal(err)
	}
	aliased := webParams{Thread: from, UploadIDs: []string{alias}}
	if err := w.prepareUploads(&aliased); err == nil {
		t.Fatal("symlinked upload accepted")
	}
	p := webParams{Thread: from, UploadIDs: []string{image}}
	if err := w.prepareUploads(&p); err != nil {
		t.Fatal(err)
	}
	p.Thread = to
	if err := w.linkDraftUploads(&p); err != nil {
		t.Fatal(err)
	}
	restored := webParams{Thread: to, UploadIDs: p.UploadIDs}
	if err := w.prepareUploads(&restored); err != nil {
		t.Fatal(err)
	}
	if err := normalizeWebPrompt(&restored); err != nil {
		t.Fatal("a file alone can be sent", err)
	}
	input := promptInput(restored)
	if len(input) != 2 || input[1]["type"] != "localImage" ||
		!strings.HasPrefix(input[1]["path"].(string), webUploadDirectory(cfg, to)) {
		t.Fatal("image did not follow the new draft", input)
	}
	if _, err := os.Stat(original); err != nil {
		t.Fatal("original draft lost its attachment", err)
	}
}
