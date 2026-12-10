package nativecli

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"

	"github.com/codeasy-digix/codexm/internal/config"
)

// Looking up a receipt must never start a runtime or repeat a mutation.
func webSendStatus(c config.Config, owner string, p webParams) (map[string]string, error) {
	if owner == "" || !threadID.MatchString(p.Thread) || !operationID.MatchString(p.Request) || len(p.PriorInput) > 192*1024 {
		return nil, errors.New("invalid send receipt request")
	}
	unknown := map[string]string{"status": "unknown"}
	data, err := os.ReadFile(operationFile(c, owner, p.Request))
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
