package nativecli

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/codeasy-digix/codexm/internal/config"
)

const memberMessagePrefix = "codexm-member-"

var memberName = regexp.MustCompile(`^[A-Za-z0-9_.@-]{1,64}$`)

type webMemberAuthor struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func (a *webMemberAuthor) valid() bool {
	return a != nil && memberName.MatchString(a.Name) &&
		fmt.Sprintf("%x", sha256.Sum256([]byte(strings.ToLower(a.Name)))) == a.ID
}

func webInputAuthor(c config.Config, principal string, grant *webAssignment) (*webMemberAuthor, error) {
	if !webMemberID.MatchString(principal) {
		return nil, nil
	}
	author := &webMemberAuthor{ID: principal}
	if grant != nil {
		author.Name = grant.Username
	} else {
		path := filepath.Join(c.StateDir(), "web", "members", principal+".json")
		info, err := os.Lstat(path)
		if os.IsNotExist(err) {
			return nil, nil // There is no web login for this principal.
		}
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 4096 {
			return nil, errWebMemberPermissions
		}
		body, err := os.ReadFile(path)
		var login struct{ Username string }
		if err != nil || json.Unmarshal(body, &login) != nil {
			return nil, errWebMemberPermissions
		}
		author.Name = login.Username
	}
	if !author.valid() {
		return nil, errWebMemberPermissions
	}
	return author, nil
}

func (r Request) nativeMessageID() string {
	if r.memberMessageID != "" {
		return r.memberMessageID
	}
	return r.Operation
}

func registerMemberAppearance(c config.Config, thread string, author *webMemberAuthor) error {
	dir := filepath.Join(c.StateDir(), "web", "member-participants", thread)
	path := filepath.Join(dir, author.ID)
	if _, err := os.Lstat(path); err == nil {
		return nil
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if os.IsExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	return file.Close()
}

func memberMessageAuthor(state, thread, id string) *webMemberAuthor {
	key, ok := strings.CutPrefix(id, memberMessagePrefix)
	if !ok || !webMemberID.MatchString(key) {
		return nil
	}
	body, err := os.ReadFile(filepath.Join(state, "native-cli", "operations", key+".json"))
	var receipt operation
	if err != nil || json.Unmarshal(body, &receipt) != nil || receipt.MemberThread != thread || !receipt.MemberAuthor.valid() {
		return nil
	}
	return receipt.MemberAuthor
}

func attributeWebMessage(state, thread, clientID string, raw json.RawMessage) json.RawMessage {
	author := memberMessageAuthor(state, thread, clientID)
	if author == nil {
		return raw
	}
	var item map[string]json.RawMessage
	if json.Unmarshal(raw, &item) != nil || item == nil {
		return raw
	}
	item["memberAuthor"], _ = json.Marshal(author)
	body, err := json.Marshal(item)
	if err != nil {
		return raw
	}
	return body
}

func (w *WebChat) attributeMemberInput(r *Request, p webParams, grant *webAssignment) error {
	if strings.HasPrefix(r.Operation, memberMessagePrefix) {
		return errors.New("reserved web message id")
	}
	if !w.webOnly || p.Thread == "" || (r.Method != "web.send" && r.Method != "web.resume") ||
		r.Owner == "" || !operationID.MatchString(r.Operation) {
		return nil
	}
	author, err := webInputAuthor(w.c, p.Principal, grant)
	if author == nil || err != nil {
		return err
	}
	if err := registerMemberAppearance(w.c, p.Thread, author); err != nil {
		return errors.New("회원 표시 정보를 저장하지 못했습니다. 입력은 전송되지 않았습니다.")
	}
	r.memberAuthor, r.memberThread = author, p.Thread
	r.memberMessageID = memberMessagePrefix + strings.TrimSuffix(filepath.Base(operationFile(w.c, r.Owner, r.Operation)), ".json")
	return nil
}
