package nativecli

import (
	"cmp"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/codeasy-digix/codexm/internal/config"
)

type webInputPosition struct {
	ItemID string `json:"itemId"`
	At     int64  `json:"at"`
}

func webInputOrderPath(state, thread, turn string) string {
	if state == "" || !threadID.MatchString(thread) || !threadID.MatchString(turn) {
		return ""
	}
	return filepath.Join(state, "web-chat", "input-order", thread, turn+".json")
}

func readWebInputOrder(path string) map[string]webInputPosition {
	if path == "" {
		return nil
	}
	var order map[string]webInputPosition
	body, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(body, &order) != nil {
		return nil
	}
	return order
}

// Only the connection observing the native writer calls this, in event order.
// A failed display-metadata write cannot undo or retry the accepted input.
func recordWebInputOrder(state, thread, turn, input, reply string) {
	path := webInputOrderPath(state, thread, turn)
	if path == "" {
		return
	}
	order := readWebInputOrder(path)
	if order[input].ItemID != "" {
		return
	}
	if order == nil {
		order = make(map[string]webInputPosition)
	}
	order[input] = webInputPosition{ItemID: reply, At: time.Now().UnixMilli()}
	body, _ := json.Marshal(order)
	_ = config.AtomicWrite(path, body, 0600)
}

func (w *WebChat) goalInputDir(thread string) string {
	return filepath.Join(w.c.StateDir(), "web-chat", "goal-inputs", thread)
}

// A goal-only RPC has no native user message. Save its accepted input for
// display without submitting another prompt or changing the native history.
func (w *WebChat) recordWebGoalInput(thread string, request Request, objective, observedTurn, afterItem string, sentAt int64) error {
	id := fmt.Sprintf("goal-%x", sha256.Sum256([]byte(request.Owner+"\x00"+request.Operation)))
	input := webRelayedInput{ID: id, Text: "/goal " + objective, ObservedTurn: observedTurn, AfterItem: afterItem,
		SentAt: sentAt, AcceptedAt: time.Now().UnixMilli()}
	body, err := json.Marshal(input)
	if err != nil {
		return err
	}
	return config.AtomicWrite(filepath.Join(w.goalInputDir(thread), id+".json"), body, 0600)
}

func (w *WebChat) recordedWebInputs(thread string) []webRelayedInput {
	inputs := webRelayedInputs(w.c, thread)
	dir := w.goalInputDir(thread)
	entries, _ := os.ReadDir(dir)
	for _, file := range entries {
		if !file.Type().IsRegular() || filepath.Ext(file.Name()) != ".json" {
			continue
		}
		var input webRelayedInput
		body, err := os.ReadFile(filepath.Join(dir, file.Name()))
		if err == nil && json.Unmarshal(body, &input) == nil && file.Name() == input.ID+".json" &&
			input.Text != "" && input.SentAt > 0 && input.AcceptedAt > 0 {
			inputs = append(inputs, input)
		}
	}
	slices.SortStableFunc(inputs, func(a, b webRelayedInput) int { return cmp.Compare(a.SentAt, b.SentAt) })
	return inputs
}
