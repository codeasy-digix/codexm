package nativecli

import (
	"context"
	"errors"
	"slices"
)

// A stopped turn can be continued on its original chat with one new official
// turn. The caller holds the chat mutation lock and the queue remains paused.
func (w *WebChat) resumeStoppedTurn(ctx context.Context, target *webConnection, r Request, p webParams) (any, error) {
	paused, err := w.readQueuePause(p.Thread)
	if err != nil {
		return nil, err
	}
	if !w.webOnly || p.Turn == "" || paused == "" || p.QueuePause != paused {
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
	goal, err := owner.client.Goal(ctx, p.Thread)
	if err != nil {
		return nil, err
	}
	if goal != nil && goal.Status != "complete" {
		return nil, errors.New("상단의 목표 메뉴에서 목표를 재개해 주세요.")
	}
	native, err := readWebQueue(ctx, owner.client, p.Thread)
	if err != nil {
		return nil, err
	}
	if len(native.Data) > 0 {
		return nil, errors.New("Codex 기본 대기열에 입력이 남아 있습니다. 대기열을 먼저 확인해 주세요.")
	}
	queue, err := w.readOwnedQueue(p.Thread)
	if err != nil {
		return nil, err
	}
	index := slices.IndexFunc(queue, func(input webQueuedInput) bool {
		return input.State == "held" && input.ResumeFrom != "" && input.ResumedTurn == p.Turn
	})
	if err := w.verifyLogin(ctx, owner.web); err != nil {
		return nil, err
	}
	result, err := w.startWebTurn(ctx, owner, target, r, webParams{Thread: p.Thread, Text: ContinuePrompt, Mode: "immediate"})
	if err != nil {
		return nil, err
	}
	if index >= 0 {
		// The accepted native turn is authoritative even if cleanup fails.
		_ = w.saveOwnedQueue(p.Thread, slices.Delete(queue, index, index+1))
	}
	return result, nil
}
