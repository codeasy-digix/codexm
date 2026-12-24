package nativecli

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/codeasy-digix/codexm/internal/catalog"
	"github.com/codeasy-digix/codexm/internal/config"
	"github.com/codeasy-digix/codexm/internal/jobs"
	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

var errWebExitOwner = errors.New("이 채팅의 실행 연결을 확인할 수 없습니다. 열어 둔 Codex 앱이나 CLI에서 종료해 주세요.")

func (w *WebChat) exitWebThread(ctx context.Context, r Request, p webParams) (any, error) {
	if !w.webOnly {
		return nil, errors.New("채팅 종료는 웹 전용 실행에서 사용할 수 있습니다.")
	}
	return w.exitThread(ctx, r, p, nil)
}

// A non-nil target restricts the entire operation to the web child and
// turn captured at confirmation. Never fall back to an external owner.
func (w *WebChat) exitThread(ctx context.Context, r Request, p webParams, target *webQuitTarget) (any, error) {
	unlock, err := lockChatMutation(ctx, w.c, p.Thread)
	if err != nil {
		return nil, err
	}
	defer unlock()
	if w.guiTransferActive(p.Thread) {
		return nil, errWebGUITransferPending
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	member, err := webThreadMember(w.c, p.Thread)
	if err != nil {
		return nil, err
	}
	allowExternal := target == nil && member == "" && (p.Principal == "" || p.Principal == webPrimaryUser)
	home := config.Expand(w.c.Runtime.SharedCodexHome)
	pids, err := webHandoffWriters(ctx, home, p.Thread)
	if err != nil || len(pids) > 1 {
		return nil, errWebExitOwner
	}
	if target != nil && (len(pids) != 1 || pids[0] != target.pid) {
		return nil, errWebExitOwner
	}
	var owner *webInputOwner
	if len(pids) == 1 {
		owner, err = w.openInputOwnerFor(ctx, p.Thread, pids[0], allowExternal)
		if err != nil {
			if allowExternal && w.guiRelayThread(p.Thread) != "" {
				if gui, err := w.identifyGUI(ctx, pids[0]); err == nil {
					return w.exitGUIWebThread(ctx, r, p, gui)
				}
			}
			return nil, errWebExitOwner
		}
		defer owner.release()
		if target != nil {
			if owner.web == nil || owner.web.generation != target.generation {
				return nil, errWebExitOwner
			}
			current, err := webQuitState(ctx, owner.web, p.Thread)
			// The same turn may have finished naturally during confirmation.
			// A new turn (including one already completed) is never covered.
			if err != nil || current.latest != target.latest || (current.active && !target.active) {
				return nil, errWebExitOwner
			}
		}
		if err := w.verifyMemberWriter(p.Thread, owner); err != nil {
			return nil, err
		}
		if owner.web == nil {
			if err := verifyWebReleaseArchive(ctx, owner.client, p.Thread); err != nil {
				return nil, err
			}
		}
	}
	queue, err := w.readOwnedQueue(p.Thread)
	if err != nil {
		return nil, err
	}
	pause, err := w.readQueuePause(p.Thread)
	if err != nil {
		return nil, err
	}
	holdQueue := func() error {
		if pause == r.Operation {
			return nil
		}
		if err := config.AtomicWrite(w.queuePausePath(p.Thread), []byte(r.Operation), 0600); err != nil {
			return err
		}
		pause = r.Operation
		return nil
	}
	if owner != nil {
		var interrupted string
		var goal *jobs.Goal
		beforeStop := func(ctx context.Context, turn string) error {
			if turn != p.Turn {
				return errors.New("현재 작업이 바뀌었습니다. 실행 상태를 확인한 뒤 종료해 주세요.")
			}
			if err := holdQueue(); err != nil {
				return err
			}
			var err error
			goal, err = pauseWebGoalForStop(ctx, owner.client, p.Thread)
			interrupted = turn
			return err
		}
		if err := w.settleWebTurn(ctx, owner, p.Thread, p.Turn != "", beforeStop); err != nil {
			return nil, err
		}
		if interrupted != "" {
			if err := w.removeStoppedContinuation(p.Thread, interrupted, goal); err != nil {
				return nil, err
			}
		}
	}
	if pause != "" || nextWebQueuedInput(queue) >= 0 {
		if err := holdQueue(); err != nil {
			return nil, err
		}
	}
	if cr.WriterBusy(home, p.Thread) {
		if owner == nil {
			return nil, errWebExitOwner
		}
		if owner.web == nil {
			if err := w.archiveWebWriter(ctx, owner, p.Thread); err != nil {
				return nil, err
			}
			if err := restoreReleasedWebThread(ctx, owner.client, home, p.Thread); err != nil {
				return nil, err
			}
		} else {
			if err := w.verifyInputOwner(ctx, owner, p.Thread, false); err != nil {
				return nil, err
			}
			if err := callWebInput(ctx, owner.client, "thread/unsubscribe", map[string]any{"threadId": p.Thread}, nil); err != nil {
				return nil, err
			}
			if err := w.waitWebRelease(ctx, owner, p.Thread); err != nil {
				return nil, err
			}
		}
	}
	if cr.WriterBusy(home, p.Thread) {
		return nil, errWebWriterStillHeld
	}
	return map[string]any{"thread_id": p.Thread, "status": "released"}, nil
}

func (w *WebChat) exitGUIWebThread(ctx context.Context, r Request, p webParams, gui guiOwner) (any, error) {
	home := config.Expand(w.c.Runtime.SharedCodexHome)
	activity := w.readWebProcessActivity(ctx, home, p.Thread, gui.Writer)
	if activity.State != "idle" && (activity.State != "running" || activity.TurnID != p.Turn) {
		return nil, errWebGUITransferChanged
	}
	c, err := w.connection(ctx, "default")
	if err != nil {
		return nil, err
	}
	defer w.releaseConnection(c)
	if err := verifyWebReleaseArchive(ctx, c.client, p.Thread); err != nil {
		return nil, err
	}
	if err := w.pauseGUITransferQueue(p.Thread, r.Operation); err != nil {
		return nil, err
	}
	turn := ""
	if activity.State == "running" {
		turn = activity.TurnID
	}
	id, err := w.queueGUIRelay(ctx, c, r, p, gui, turn, "archive")
	if err != nil {
		_ = w.finishGUITransferQueue(p.Thread, r.Operation, nil)
		return nil, err
	}
	w.watchGUITransfer(c, p.Thread, func(ctx context.Context) { w.finishGUIExit(ctx, c, p.Thread, r.Operation, id) })
	return map[string]string{"thread_id": p.Thread, "status": "pending", "relay_id": id}, nil
}

func (w *WebChat) finishGUIExit(ctx context.Context, c *webConnection, thread, operation, id string) {
	receipt, err := waitGUITransfer(ctx, w.c, id)
	if err != nil {
		return
	}
	unlock, err := lockChatMutation(ctx, w.c, thread)
	if err != nil {
		return
	}
	defer unlock()
	if receipt.State == "expired" || receipt.State == "rejected" {
		_ = w.finishGUITransferQueue(thread, operation, nil)
		return
	}
	// A handoff pause may be cleared by the next handoff. Once the relay
	// attempts an exit, the saved queue must wait for an explicit resume.
	pause, err := w.readQueuePause(thread)
	if err == nil && (pause == guiHandoffPause(operation) || strings.HasPrefix(pause, queueOnlyPausePrefix)) {
		queue, readErr := w.readOwnedQueue(thread)
		if receipt.State == "released" && receipt.ObservedTurn == "" && readErr == nil && nextWebQueuedInput(queue) < 0 {
			err = w.finishGUITransferQueue(thread, operation, nil)
		} else {
			err = config.AtomicWrite(w.queuePausePath(thread), []byte(operation), 0600)
		}
	}
	if receipt.State != "released" {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 50*time.Second)
	defer cancel()
	home := config.Expand(w.c.Runtime.SharedCodexHome)
	if err == nil {
		source := &webInputOwner{pid: receipt.PID, incarnation: receipt.Process}
		err = w.waitWebRelease(ctx, source, thread)
	}
	if err == nil {
		restore, done := context.WithTimeout(ctx, 35*time.Second)
		err = restoreReleasedWebThread(restore, c.client, home, thread)
		done()
		if errors.Is(err, errWebInputUnconfirmed) {
			// An unarchive can complete after its RPC times out. Observe the
			// resulting state without issuing the mutation again.
			err = waitWebExitRestore(ctx, home, thread)
		}
	}
	if err == nil && cr.WriterBusy(home, thread) {
		err = errWebWriterStillHeld
	}
	state, failure := "accepted", ""
	if err != nil {
		state, failure = "unknown", cr.SafeText(err.Error())
	}
	_ = updateGUIRelay(w.c, id, func(saved *webGUIRelayReceipt) error {
		if saved.State == "released" {
			saved.State, saved.Failure = state, failure
		}
		return nil
	})
}

func waitWebExitRestore(ctx context.Context, home, thread string) error {
	for ctx.Err() == nil {
		if cr.WriterBusy(home, thread) {
			return errWebWriterStillHeld
		}
		if archived, err := catalog.Archived(ctx, home, thread); err == nil && !archived {
			return nil
		}
		select {
		case <-ctx.Done():
		case <-time.After(150 * time.Millisecond):
		}
	}
	return errors.New("GUI 채팅의 복원 상태를 확인하지 못했습니다. 보관함을 확인해 주세요.")
}
