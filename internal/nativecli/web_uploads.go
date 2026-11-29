package nativecli

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/codeasy-digix/codexm/internal/config"
)

const (
	webUploadCount = 5
	webUploadBytes = 20 << 20
)

var webUploadID = regexp.MustCompile(`^[0-9a-f]{32}$`)

type webUpload struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Size int64  `json:"size"`

	path  string
	image bool
}

func webUploadDirectory(c config.Config, thread string) string {
	return filepath.Join(c.StateDir(), "web", "uploads-v1", strings.ToLower(thread))
}

func webUploadIDs(files []webUpload) []string {
	ids := make([]string, 0, len(files))
	for _, file := range files {
		ids = append(ids, file.ID)
	}
	return ids
}

func (w *WebChat) prepareUploads(p *webParams) error {
	if len(p.UploadIDs) == 0 {
		return nil
	}
	if !threadID.MatchString(p.Thread) || len(p.UploadIDs) > webUploadCount {
		return errors.New("한 입력에 파일을 5개까지 첨부할 수 있습니다.")
	}
	missing := errors.New("첨부 파일을 확인할 수 없습니다. 다시 첨부해 주세요.")
	dir := webUploadDirectory(w.c, p.Thread)
	seen := make(map[string]bool, len(p.UploadIDs))
	p.uploads = make([]webUpload, 0, len(p.UploadIDs))
	for _, id := range p.UploadIDs {
		if !webUploadID.MatchString(id) || seen[id] {
			return missing
		}
		seen[id] = true
		entries, err := os.ReadDir(filepath.Join(dir, id))
		if err != nil || len(entries) != 1 || !entries[0].Type().IsRegular() {
			return missing
		}
		name := entries[0].Name()
		rel := filepath.Join(id, name)
		file, info, err := openArtifactSource(dir, rel)
		if err != nil {
			return missing
		}
		var head [512]byte
		n, readErr := file.Read(head[:])
		_ = file.Close()
		if info.Size() > webUploadBytes || (readErr != nil && !errors.Is(readErr, io.EOF)) {
			return missing
		}
		upload := webUpload{ID: id, Name: name, Size: info.Size(), path: filepath.Join(dir, rel)}
		switch artifactMIME(head[:n]) {
		case "image/png", "image/jpeg", "image/gif", "image/webp":
			upload.image = true
		}
		p.uploads = append(p.uploads, upload)
	}
	return nil
}

// A new empty draft can get a different native ID when its login changes.
// Keep the uploaded bytes available to both draft IDs until send is confirmed.
func (w *WebChat) linkDraftUploads(p *webParams) error {
	dir := webUploadDirectory(w.c, p.Thread)
	for i := range p.uploads {
		file := &p.uploads[i]
		dest := filepath.Join(dir, file.ID)
		if err := os.MkdirAll(dest, 0700); err != nil {
			return err
		}
		path := filepath.Join(dest, file.Name)
		if err := os.Link(file.path, path); err != nil {
			return errors.New("새 채팅으로 첨부 파일을 넘기지 못했습니다. 초안을 확인해 주세요.")
		}
		file.path = path
	}
	return nil
}

func webUploadText(text string, files []webUpload) string {
	if len(files) == 0 {
		return text
	}
	var body strings.Builder
	body.WriteString(text)
	body.WriteString("\n\n첨부 파일")
	for _, file := range files {
		body.WriteString("\n- ")
		body.WriteString(file.path)
	}
	return body.String()
}
