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

func (w *WebChat) goalInputDir(thread string) string {
	return filepath.Join(w.c.StateDir(), "web-chat", "goal-inputs", thread)
}

// A goal-only RPC has no native user message. Save its accepted input for
// display without submitting another prompt or changing the native history.
func (w *WebChat) recordWebGoalInput(thread string, request Request, objective string, sentAt int64) error {
	id := fmt.Sprintf("goal-%x", sha256.Sum256([]byte(request.Owner+"\x00"+request.Operation)))
	input := webRelayedInput{ID: id, Text: "/goal " + objective, SentAt: sentAt, AcceptedAt: time.Now().UnixMilli()}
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
