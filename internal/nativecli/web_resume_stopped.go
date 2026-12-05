package nativecli

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/codeasy-digix/codexm/internal/config"
)

type webStoppedTurn struct {
	ID    string `json:"id,omitempty"`
	Token string `json:"token"`
}

func (w *WebChat) stoppedTurnPath(id string) string {
	return filepath.Join(filepath.Dir(w.queuePath(id)), id+".stopped")
}

func (w *WebChat) readStoppedTurn(id, pause string) (*webStoppedTurn, error) {
	body, err := os.ReadFile(w.stoppedTurnPath(id))
	if os.IsNotExist(err) {
		if legacyStopPause(pause) {
			return &webStoppedTurn{Token: pause}, nil
		}
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var stopped webStoppedTurn
	if err := json.Unmarshal(body, &stopped); err != nil || stopped.Token == "" {
		return nil, errors.New("중지한 작업의 상태를 읽을 수 없습니다.")
	}
	return &stopped, nil
}

func (w *WebChat) saveStoppedTurn(id string, stopped webStoppedTurn) error {
	body, err := json.Marshal(stopped)
	if err != nil {
		return err
	}
	return config.AtomicWrite(w.stoppedTurnPath(id), body, 0600)
}

func legacyStopPause(pause string) bool {
	return pause != "" && !strings.HasPrefix(pause, queueOnlyPausePrefix) && !strings.HasPrefix(pause, guiHandoffPausePrefix)
}

// A stopped turn can be continued on its original chat with one new official
// turn. The caller holds the chat mutation lock and the queue remains paused.
func (w *WebChat) resumeStoppedTurn(ctx context.Context, target *webConnection, r Request, p webParams) (any, error) {
	paused, err := w.readQueuePause(p.Thread)
	if err != nil {
		return nil, err
	}
	stopped, err := w.readStoppedTurn(p.Thread, paused)
	if err != nil {
		return nil, err
	}
	if !w.webOnly || p.Turn == "" || stopped == nil || p.QueuePause != stopped.Token || (stopped.ID != "" && p.Turn != stopped.ID) {
		return nil, errors.New("중지 상태가 바뀌었습니다. 현재 채팅을 다시 확인해 주세요.")
	}
	owner, err := w.acquireWebChat(ctx, target, p.Thread, webAcquire{prepare: true})
	if err != nil {
		return nil, err
	}
	defer owner.release()
	if err := w.verifyMemberWriter(p.Thread, owner); err != nil {
		return nil, err
	}
	delivery, err := owner.delivery(ctx, p.Thread)
	if err != nil || delivery.State != "idle" {
		return nil, errors.New("채팅이 대기 상태가 되면 중단한 작업을 이어갈 수 있습니다.")
	}
	turns, err := recentWebTurns(ctx, owner.client, p.Thread, 1)
	if err != nil {
		return nil, err
	}
	if len(turns) != 1 || turns[0].ID != p.Turn || turns[0].Status != "interrupted" {
		return nil, errors.New("이어갈 작업이 바뀌었습니다. 현재 채팅을 다시 확인해 주세요.")
	}
	native, err := readWebQueue(ctx, owner.client, p.Thread)
	if err != nil {
		return nil, err
	}
	if len(native.Data) > 0 {
		return nil, errors.New("Codex 기본 대기열에 입력이 남아 있습니다. 대기열을 먼저 확인해 주세요.")
	}
	if err := w.verifyLogin(ctx, owner.web); err != nil {
		return nil, err
	}
	goal, err := owner.client.Goal(ctx, p.Thread)
	if err != nil {
		return nil, err
	}
	if goal != nil && goal.Status != "complete" {
		if goal.Status != "paused" {
			return nil, errors.New("상단의 목표 메뉴에서 목표 상태를 확인해 주세요.")
		}
		_, err := w.changeGoal(ctx, target, webParams{Thread: p.Thread, Mode: "resume",
			ExpectedGoal: &webGoalRef{Objective: goal.Objective, CreatedAt: goal.CreatedAt}})
		if err != nil {
			return nil, err
		}
		return map[string]string{"thread_id": p.Thread, "mode": "goal"}, nil
	}
	if p.ServiceTier != "" && p.ServiceTier != "default" && p.ServiceTier != "fast" {
		return nil, errors.New("Fast 설정은 fast 또는 default여야 합니다.")
	}
	return w.startWebTurn(ctx, owner, target, r, webParams{Thread: p.Thread, Text: ContinuePrompt,
		Model: p.Model, Effort: p.Effort, ServiceTier: p.ServiceTier})
}
