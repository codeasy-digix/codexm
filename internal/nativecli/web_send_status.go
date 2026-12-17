package nativecli

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"github.com/codeasy-digix/codexm/internal/config"
)

var errWebSendCanceled = errors.New("이전 전송 시도는 마감되었습니다. 초안을 다시 보낼 수 있습니다.")

// Reserve the same receipt path as mutate, without overwriting a request that
// was admitted first. Publish a complete receipt before reporting not_sent.
func cancelUnsubmittedSend(path, thread string) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".unsent-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	receipt := operation{SendThread: thread, SendCanceled: true, Done: true,
		Error: errWebSendCanceled.Error(), ErrorCode: "input_not_sent"}
	writeErr := json.NewEncoder(file).Encode(receipt)
	syncErr := file.Sync()
	if err := errors.Join(writeErr, syncErr, file.Close()); err != nil {
		return err
	}
	if err := os.Link(file.Name(), path); err != nil {
		return err
	}
	if parent, err := os.Open(dir); err == nil {
		_ = parent.Sync()
		_ = parent.Close()
	}
	return nil
}

// A reconnect looks up the original receipt and may close a missing send.
// Neither operation starts the runtime or sends input.
func webSendStatus(c config.Config, owner string, p webParams) (map[string]string, error) {
	if owner == "" || !threadID.MatchString(p.Thread) || !operationID.MatchString(p.Request) || len(p.PriorInput) > 192*1024 {
		return nil, errors.New("invalid send receipt request")
	}
	unknown := map[string]string{"status": "unknown"}
	path := operationFile(c, owner, p.Request)
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) && p.RecoveryScope != "" {
		// The history scope identifies the exact authenticated browser session.
		// A new sign-in must not treat an older session's missing receipt as unsent.
		scope := sha256.Sum256([]byte("codexm-history\x00" + owner))
		if p.RecoveryScope == hex.EncodeToString(scope[:]) {
			if cancelErr := cancelUnsubmittedSend(path, p.Thread); cancelErr == nil {
				return map[string]string{"status": "not_sent"}, nil
			} else if !errors.Is(cancelErr, os.ErrExist) {
				return nil, cancelErr
			}
			// The concurrent request won the reservation; inspect its receipt.
			data, err = os.ReadFile(path)
		}
	}
	if os.IsNotExist(err) {
		return unknown, nil
	}
	if err != nil {
		return nil, err
	}
	var op operation
	if json.Unmarshal(data, &op) != nil || op.SendThread != "" && op.SendThread != p.Thread {
		return unknown, nil
	}
	if op.SendThread == p.Thread {
		if !op.Done {
			return map[string]string{"status": "pending"}, nil
		}
		if op.ErrorCode == "input_not_sent" {
			return map[string]string{"status": "not_sent"}, nil
		}
	} else if op.Done && op.Error == legacyWriterDeadline {
		// Old failures stored only the submission fingerprint. Require proof
		// of the exact plain send, chat and principal before releasing a draft.
		if len(p.PriorInput) == 0 {
			return map[string]string{"status": "needs_proof"}, nil
		}
		var old webParams
		fingerprint := sha256.Sum256(append([]byte("web.send\x00"), p.PriorInput...))
		if json.Unmarshal(p.PriorInput, &old) == nil && normalizeWebPrompt(&old) == nil && old.Thread == p.Thread && old.Principal == p.Principal &&
			old.Mode == "immediate" && !old.Goal && !old.Plan && !old.SwitchAccount && !old.GUIHandoff &&
			op.Fingerprint == hex.EncodeToString(fingerprint[:]) {
			return map[string]string{"status": "not_sent"}, nil
		}
	}
	if !op.Done || op.Error != "" {
		return unknown, nil
	}
	var result struct {
		Thread  string `json:"thread_id"`
		Mode    string `json:"mode"`
		Status  string `json:"status"`
		Relay   string `json:"relay_id"`
		Handoff string `json:"handoff"`
	}
	if json.Unmarshal(op.Result, &result) != nil || op.SendThread == "" && result.Thread != p.Thread {
		return unknown, nil
	}
	switch result.Mode {
	case "relay":
		if result.Status == "pending" && result.Relay != "" {
			return map[string]string{"status": "relay", "relay_id": result.Relay, "handoff": result.Handoff}, nil
		}
	case "start", "steer", "queue", "goal":
		if result.Status == "accepted" {
			return map[string]string{"status": "accepted", "thread_id": result.Thread}, nil
		}
	}
	return unknown, nil
}
