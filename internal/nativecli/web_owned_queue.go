package nativecli

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/codeasy-digix/codexm/internal/accounts"
	"github.com/codeasy-digix/codexm/internal/catalog"
	"github.com/codeasy-digix/codexm/internal/config"
	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

// A native queue can be consumed by whichever account loads the chat. Keep
// web-only submissions private until the intended account can start them.
type webQueuedInput struct {
	ID              string           `json:"id"`
	MemberMessageID string           `json:"memberMessageId,omitempty"`
	Text            string           `json:"text"`
	Account         string           `json:"account"`
	Principal       string           `json:"principal,omitempty"`
	Identity        string           `json:"identity"`
	State           string           `json:"state"`
	Detail          string           `json:"detail,omitempty"`
	Skills          []webSkill       `json:"skills,omitempty"`
	Uploads         []webUpload      `json:"uploads,omitempty"`
	Goal            bool             `json:"goal,omitempty"`
	Plan            bool             `json:"plan,omitempty"`
	Model           string           `json:"model,omitempty"`
	Effort          string           `json:"effort,omitempty"`
	ServiceTier     string           `json:"serviceTier,omitempty"`
	ResumeFrom      string           `json:"resumeFrom,omitempty"`
	ResumedTurn     string           `json:"resumedTurn,omitempty"`
	ResumeGoal      *webGoalRef      `json:"resumeGoal,omitempty"`
	GUIWriter       *processIdentity `json:"guiWriter,omitempty"`
}

const webQueueID = "web-"
const queueOnlyPausePrefix = "queue-only:"
const earlierNativeQueueUnconfirmed = "기존 대기 입력의 시작 결과를 확인해 주세요."

func queueOnlyPause(operation string) string {
	return fmt.Sprintf("%s%x", queueOnlyPausePrefix, sha256.Sum256([]byte(operation)))
}

func (w *WebChat) queuePath(id string) string {
	return filepath.Join(w.c.StateDir(), "web-chat", "queue", id+".json")
}

func (w *WebChat) readOwnedQueue(id string) ([]webQueuedInput, error) {
	b, err := os.ReadFile(w.queuePath(id))
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var q []webQueuedInput
	if err := json.Unmarshal(b, &q); err != nil {
		return nil, errors.New("웹 대기열을 읽을 수 없습니다.")
	}
	for i := range q {
		// Older releases blocked this definite pre-send rejection permanently.
		if q[i].Goal && q[i].State == "blocked" && q[i].Detail == errWebUnfinishedGoal.Error() {
			q[i].State = "pending"
		}
		// Normal web turns checked the writer immediately before turn/start.
		// A legacy goal may already have been applied before the same error.
		if !q[i].Goal && q[i].GUIWriter == nil && q[i].State == "blocked" && q[i].Detail == legacyWriterDeadline {
			q[i].State, q[i].Detail = "pending", ""
		}
	}
	// Older versions retained already-started, explicitly stopped handoff
	// markers in the queue. Never show or rearm those as pending inputs.
	return slices.DeleteFunc(q, func(input webQueuedInput) bool {
		return input.ResumeFrom != "" && input.State == "held" && input.Detail == "사용자가 이전 작업을 중지했습니다."
	}), nil
}

func (w *WebChat) saveOwnedQueue(id string, q []webQueuedInput) error {
	path := w.queuePath(id)
	if len(q) == 0 {
		err := os.Remove(path)
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	b, err := json.Marshal(q)
	if err != nil {
		return err
	}
	if len(b) > 1024*1024 {
		return errors.New("이 채팅의 웹 대기열이 가득 찼습니다.")
	}
	return config.AtomicWrite(path, b, 0600)
}

func (w *WebChat) queuePausePath(id string) string {
	return filepath.Join(filepath.Dir(w.queuePath(id)), id+".paused")
}

func (w *WebChat) readQueuePause(id string) (string, error) {
	b, err := os.ReadFile(w.queuePausePath(id))
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if len(b) == 0 || len(b) > 128 {
		return "", errors.New("대기열의 일시 중지 상태를 읽을 수 없습니다.")
	}
	return string(b), nil
}

func (w *WebChat) pauseWebQueue(ctx context.Context, id, operation string) (any, error) {
	if !w.webOnly {
		return nil, errors.New("CodexM에서 관리하는 대기열만 일시정지할 수 있습니다.")
	}
	unlock, err := lockChatMutation(ctx, w.c, id)
	if err != nil {
		return nil, err
	}
	defer unlock()
	if w.guiTransferActive(id) {
		return nil, errWebGUITransferPending
	}
	paused, err := w.readQueuePause(id)
	if err != nil {
		return nil, err
	}
	if paused != "" {
		return nil, errWebQueuePauseChanged
	}
	q, err := w.readOwnedQueue(id)
	if err != nil {
		return nil, err
	}
	if len(q) == 0 {
		return nil, errWebQueueGone
	}
	// This barrier shares the dispatcher lock and survives a restart. It
	// does not interrupt the current turn or change the native Codex queue.
	marker := queueOnlyPause(operation)
	if err := config.AtomicWrite(w.queuePausePath(id), []byte(marker), 0600); err != nil {
		return nil, err
	}
	return map[string]any{"thread_id": id, "queue_paused": true}, nil
}

var errWebQueuePauseChanged = errors.New("대기열 상태가 바뀌었습니다. 갱신된 내용을 확인해 주세요.")

// The caller holds the chat mutation lock. A stale browser must not undo a
// newer Stop request. Native-only queues retain their original saved inputs.
func (w *WebChat) resumeWebQueue(ctx context.Context, target *webConnection, p webParams) (any, error) {
	paused, err := w.readQueuePause(p.Thread)
	if err != nil {
		return nil, err
	}
	if !w.webOnly || paused == "" || p.QueuePause != paused {
		return nil, errWebQueuePauseChanged
	}
	q, err := w.readOwnedQueue(p.Thread)
	if err != nil {
		return nil, err
	}
	if !strings.HasPrefix(paused, queueOnlyPausePrefix) && nextWebQueuedInput(q) < 0 {
		if err := w.resumeNativeQueue(ctx, target, p.Thread); err != nil {
			return nil, err
		}
	}
	if err := os.Remove(w.queuePausePath(p.Thread)); err != nil {
		return nil, err
	}
	return map[string]any{"thread_id": p.Thread, "queue_resumed": true}, nil
}

func (w *WebChat) resumeNativeQueue(ctx context.Context, target *webConnection, id string) error {
	queue, err := readWebQueue(ctx, target.client, id)
	if err != nil || len(queue.Data) == 0 {
		return err
	}
	owner, err := w.acquireWebChat(ctx, target, id, webAcquire{prepare: true})
	if err != nil {
		return err
	}
	defer owner.release()
	if err := w.verifyMemberWriter(id, owner); err != nil {
		return err
	}
	delivery, err := owner.delivery(ctx, id)
	if err != nil || delivery.State == "ready" || delivery.State == "waiting" {
		return err
	}
	if delivery.State != "idle" {
		return errWebAccountBusy
	}
	if err := w.verifyLogin(ctx, owner.web); err != nil {
		return err
	}
	if err := w.verifyInputOwner(ctx, owner, id, true); err != nil {
		return err
	}
	var entry struct{ ID string }
	if json.Unmarshal(queue.Data[0], &entry) != nil || !threadID.MatchString(entry.ID) {
		return errors.New("기존 대기 입력을 확인할 수 없습니다.")
	}
	var reply struct{ Turn cr.Turn }
	if err := callWebInput(ctx, owner.client, "thread/queue/start", map[string]any{"threadId": id, "queuedSubmissionId": entry.ID}, &reply); err != nil {
		return err
	}
	if reply.Turn.ID == "" {
		return errWebInputUnconfirmed
	}
	return nil
}

func queueLoginKey(c *webConnection) string {
	if c.login.Key != "" {
		return c.login.Key
	}
	return c.login.Revision
}

func (w *WebChat) queueAccount(target *webConnection) string {
	if target.memberRuntime {
		return target.account
	}
	if target.account == "default" && target.login.Key != "" {
		if linked := accounts.LinkedNativeDefault(w.c); linked != "" &&
			accounts.InspectIdentity(w.c, linked).Key == target.login.Key {
			return linked
		}
	}
	return target.account
}

func (w *WebChat) enqueueWebInput(ctx context.Context, target *webConnection, r Request, p webParams) (any, error) {
	var gui *guiOwner
	// The native GUI queue carries input only. Web execution settings need a
	// turn started by this web queue after the native writer releases the thread.
	if p.Model == "" && p.Effort == "" && p.ServiceTier == "" && !webMemberID.MatchString(p.Principal) &&
		!p.SwitchAccount && !p.Goal && !p.Plan && len(p.SkillIDs) == 0 {
		gui = w.guiInputOwner(ctx, p.Thread, target.process.PID)
	}
	if gui == nil {
		if err := w.verifyLogin(ctx, target); err != nil {
			return nil, err
		}
	}
	home := config.Expand(w.c.Runtime.SharedCodexHome)
	if entry, err := catalog.Lookup(ctx, home, p.Thread); err == nil {
		if entry.Archived {
			return nil, errors.New("보관된 채팅은 복원한 뒤 입력할 수 있습니다.")
		}
	} else if thread, readErr := target.client.Read(ctx, p.Thread, false); readErr != nil || thread.ID != p.Thread {
		return nil, errors.New("대기 입력을 추가할 채팅을 찾을 수 없습니다.")
	}
	q, err := w.readOwnedQueue(p.Thread)
	if err != nil {
		return nil, err
	}
	paused, err := w.readQueuePause(p.Thread)
	if err != nil {
		return nil, err
	}
	if len(q) == 0 && legacyStopPause(paused) && !w.guiTransferActive(p.Thread) {
		// Old releases also left a barrier after stopping an empty queue.
		// With both queues now empty, preserve the resume token separately.
		if native, err := readWebQueue(ctx, target.client, p.Thread); err == nil && len(native.Data) == 0 {
			stopped, err := w.readStoppedTurn(p.Thread, paused)
			if err != nil {
				return nil, err
			}
			if err := w.saveStoppedTurn(p.Thread, *stopped); err != nil {
				return nil, err
			}
			if err := os.Remove(w.queuePausePath(p.Thread)); err != nil {
				return nil, err
			}
			paused = ""
		}
	}
	if len(q) >= 100 {
		return nil, errors.New("이 채팅의 웹 대기열이 가득 찼습니다.")
	}
	queued := webQueuedInput{ID: webQueueID + r.Operation, MemberMessageID: r.memberMessageID, Text: p.Text, Account: w.queueAccount(target),
		Identity: queueLoginKey(target), State: "pending", Skills: p.selectedSkills, Goal: p.Goal, Plan: p.Plan,
		Model: p.Model, Effort: p.Effort, ServiceTier: p.ServiceTier, Uploads: p.uploads}
	if grant := assignedProject(ctx); grant != nil {
		queued.Principal = grant.principal
	}
	if gui != nil {
		queued.GUIWriter = &gui.Writer
	}
	q = append(q, queued)
	if err := w.saveOwnedQueue(p.Thread, q); err != nil {
		return nil, err
	}
	result := map[string]any{"thread_id": p.Thread, "mode": "queue", "queued_id": queued.ID, "status": "accepted",
		"account": queued.Account, "gui": queued.GUIWriter != nil, "handoffError": "", "plan": p.Plan, "queue_paused": paused != ""}
	// Assigned inputs are durable even during an operator turn. The normal
	// dispatcher revalidates the grant and may only take an idle writer.
	if paused != "" || queued.Principal != "" {
		return result, nil
	}
	if queued.GUIWriter != nil {
		if len(q) == 1 {
			if err := w.dispatchGUIQueue(ctx, target, p.Thread, q, 0); err != nil {
				result["handoffError"] = cr.SafeText(err.Error())
			} else {
				result["handoffError"] = q[0].Detail
			}
		}
		return result, nil
	}
	if (!p.SwitchAccount || p.Plan) && target.hasActiveQueueTurn(ctx, p.Thread) {
		// The saved input can wait for the turn already running on this login.
		return result, nil
	}
	// The user's current submit can interrupt an old account. An automatic
	// dispatch after a browser/service disconnect never interrupts a turn.
	staged := false
	owner, err := w.acquireWebChat(ctx, target, p.Thread, webAcquire{
		prepare: true, interrupt: !p.Plan, external: p.SwitchAccount && !p.Plan,
		beforeInterrupt: func(ctx context.Context, turn string) error {
			updated, err := w.stageQueueContinuation(ctx, target, p.Thread, turn, queued, q)
			if err == nil {
				q, staged = updated, true
			}
			return err
		},
	})
	if err != nil {
		index := len(q) - 1
		if staged {
			index = 0
		} else if errors.Is(err, errWebInputUnconfirmed) {
			q[index].State = "blocked"
		}
		_ = w.noteQueueWait(p.Thread, q, index, err)
		result["handoffError"] = q[index].Detail
		return result, nil
	}
	defer owner.release()
	if !p.Plan && (p.SwitchAccount || staged) {
		if err := w.pinQueueToAccount(p.Thread, q, owner.web); err != nil {
			result["handoffError"] = cr.SafeText(err.Error())
			return result, nil
		}
	}
	if staged {
		q[0].State, q[0].Detail = "pending", ""
		if err := w.saveOwnedQueue(p.Thread, q); err != nil {
			result["handoffError"] = cr.SafeText(err.Error())
			return result, nil
		}
	}
	if len(q) == 1 || !p.Plan && (p.SwitchAccount || staged) {
		if err := w.startQueuedInput(ctx, owner, p.Thread, q); err != nil {
			result["handoffError"] = cr.SafeText(err.Error())
		} else if staged && q[0].ResumeFrom != "" {
			result["continuationStarted"] = q[0].State == "running" && q[0].Detail == ""
			result["handoffError"] = q[0].Detail
		}
	}
	return result, nil
}

// Save a queue head before stopping the old turn. An unfinished handoff must
// hold the following input, including across a bridge restart.
func (w *WebChat) stageQueueContinuation(ctx context.Context, target *webConnection, id, turn string, queued webQueuedInput, q []webQueuedInput) ([]webQueuedInput, error) {
	goal, err := target.client.Goal(ctx, id)
	if err != nil {
		return nil, err
	}
	continuation := webQueuedInput{ID: webQueueID + "continue:" + strings.TrimPrefix(queued.ID, webQueueID),
		Text: ContinuePrompt, Account: queued.Account, Identity: queued.Identity, ResumeFrom: turn,
		State: "blocked", Detail: "이전 작업의 인계 결과를 확인해 주세요."}
	if goal != nil && goal.Status == "active" {
		continuation.ResumeGoal = &webGoalRef{Objective: goal.Objective, CreatedAt: goal.CreatedAt}
	}
	updated := append([]webQueuedInput{continuation}, q...)
	if i := slices.IndexFunc(q, func(input webQueuedInput) bool { return input.ResumeFrom != "" }); i >= 0 {
		sameGoal := continuation.ResumeGoal != nil && q[i].ResumeGoal != nil && q[i].ResumeGoal.matches(goal)
		if q[i].State != "running" || (q[i].ResumedTurn != turn && !sameGoal) {
			return nil, errors.New("이전에 중단한 작업의 이어가기 상태를 먼저 확인해 주세요.")
		}
		// The running continuation is itself the turn being handed over.
		updated = slices.Delete(updated, i+1, i+2)
	}
	if err := w.saveOwnedQueue(id, updated); err != nil {
		return nil, err
	}
	return updated, nil
}

// An explicit change must not jump back to the depleted login when an earlier
// queue entry reaches the front. Each entry stays bound to its original login.
func (w *WebChat) pinQueueToAccount(id string, q []webQueuedInput, target *webConnection) error {
	key := queueLoginKey(target)
	changed := false
	for i := range q {
		entry := &q[i]
		if entry.Principal != "" {
			continue // Operator account changes cannot rebind or hold assigned work.
		}
		switch {
		case entry.State == "pending" && (entry.GUIWriter != nil || entry.Identity != key):
			entry.State, entry.Detail = "held", "다른 계정으로 전환하여 보류했습니다. 큐에서 꺼내 다시 보낼 수 있습니다."
			changed = true
		case entry.State == "held" && entry.GUIWriter == nil && entry.Identity == key:
			entry.State, entry.Detail = "pending", ""
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return w.saveOwnedQueue(id, q)
}

func nextWebQueuedInput(q []webQueuedInput) int {
	// Prefer ready operator work over assigned inputs, FIFO within each
	// role. Never jump a running continuation or an uncertain submission.
	first := -1
	for i, entry := range q {
		if !entry.blocksFollowing() {
			continue
		}
		if first == -1 {
			first = i
		}
		if entry.State != "pending" || entry.ResumeFrom != "" {
			break
		}
		if entry.Principal == "" {
			return i
		}
	}
	return first
}

func (input webQueuedInput) blocksFollowing() bool {
	switch input.State {
	case "held", "paused":
		return false
	case "blocked":
		// Only a definite failure can be passed. A handoff continuation
		// or a native queue submission can still have an unresolved outcome.
		return input.ResumeFrom != "" || input.Detail == earlierNativeQueueUnconfirmed ||
			input.Detail == errWebInputUnconfirmed.Error()
	default:
		return true
	}
}

func (w *WebChat) noteQueueWait(id string, q []webQueuedInput, index int, err error) error {
	detail := ""
	if err != nil && !errors.Is(err, errWebAccountBusy) {
		detail = cr.SafeText(err.Error())
	}
	if q[index].Detail == detail {
		return nil
	}
	q[index].Detail = detail
	return w.saveOwnedQueue(id, q)
}

func (w *WebChat) dispatchQueued(ctx context.Context) error {
	if !w.webOnly {
		return nil
	}
	entries, err := os.ReadDir(filepath.Dir(w.queuePath("")))
	if os.IsNotExist(err) || (err == nil && len(entries) == 0) {
		return nil
	}
	if err != nil {
		return err
	}
	// One chat per pass keeps an unavailable account from monopolizing stdio.
	i := len(entries)
	for index, entry := range entries {
		if entry.Name() > w.queueCursor {
			i = index
			break
		}
	}
	for offset := range len(entries) {
		file := entries[(i+offset)%len(entries)]
		id := strings.TrimSuffix(file.Name(), ".json")
		if file.IsDir() || id == file.Name() || !threadID.MatchString(id) {
			continue
		}
		w.queueCursor = file.Name()
		ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
		defer cancel()
		return w.advanceOwnedQueue(ctx, id)
	}
	return nil
}

func (w *WebChat) advanceOwnedQueue(ctx context.Context, id string) error {
	unlock, err := lockChatMutation(ctx, w.c, id)
	if err != nil {
		return err
	}
	defer unlock()
	if paused, err := w.readQueuePause(id); err != nil || paused != "" {
		return err
	}
	q, err := w.readOwnedQueue(id)
	index := nextWebQueuedInput(q)
	if err != nil || index < 0 || (q[index].State != "pending" && q[index].State != "running") {
		return err
	}
	next := q[index]
	entry, err := catalog.Lookup(ctx, config.Expand(w.c.Runtime.SharedCodexHome), id)
	if err == nil && entry.Archived {
		return w.noteQueueWait(id, q, index, errors.New("채팅이 보관돼 있습니다. 복원하면 대기 입력을 이어갑니다."))
	}
	account := next.Account
	if next.GUIWriter != nil {
		account = "default" // Only submits to the native queue. The GUI owns execution and its login.
	}
	member, err := webThreadMember(w.c, id)
	if err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	if next.Principal != "" {
		grant, err := readWebAssignment(w.c, next.Principal)
		if err != nil || grant == nil || grant.Thread != id || next.GUIWriter != nil || (len(next.Skills) != 0 && !grant.ExternalTools) {
			return w.noteQueueWait(id, q, index, errWebMemberPermissions)
		}
		ctx = context.WithValue(ctx, webAssignmentKey{}, grant)
		member, account = grant.principal, grant.executionAccount()
	}
	target, err := w.chatConnection(ctx, account, member != "")
	if err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	defer w.releaseConnection(target)
	if next.GUIWriter != nil {
		return w.dispatchGUIQueue(ctx, target, id, q, index)
	}
	if next.Identity != queueLoginKey(target) {
		q[index].State, q[index].Detail = "held", "등록한 로그인과 현재 로그인이 다릅니다. 대기 입력을 다시 지정해 주세요."
		return w.saveOwnedQueue(id, q)
	}
	if err := w.verifyLogin(ctx, target); err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	if target.hasActiveQueueTurn(ctx, id) {
		return w.noteQueueWait(id, q, index, nil)
	}
	if next.State == "running" {
		if next.ResumeGoal != nil {
			return w.checkQueuedGoal(ctx, target, id, q, index)
		}
		return w.checkQueueContinuation(ctx, target, id, q, index)
	}
	owner, err := w.acquireWebChat(ctx, target, id, webAcquire{prepare: true, objective: goalObjective(next.Text, next.Goal)})
	if err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	defer owner.release()
	return w.startQueuedInput(ctx, owner, id, q)
}

func (c *webConnection) hasActiveQueueTurn(ctx context.Context, id string) bool {
	probe, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
	defer cancel()
	thread, err := c.client.Read(probe, id, false)
	return err == nil && thread.ID == id && thread.Status.Type == "active"
}

func (w *WebChat) checkQueueContinuation(ctx context.Context, target *webConnection, id string, q []webQueuedInput, index int) error {
	turns, err := recentWebTurns(ctx, target.client, id, 8)
	if err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	for _, turn := range turns {
		if turn.ID != q[index].ResumedTurn {
			continue
		}
		switch turn.Status {
		case "inProgress":
			return nil
		case "completed":
			return w.saveOwnedQueue(id, slices.Delete(q, index, index+1))
		case "failed", "interrupted":
			return w.blockQueueContinuation(id, q, index, "이어가던 작업이 중단됐습니다. 다음 입력은 대기 중입니다.")
		}
	}
	return w.blockQueueContinuation(id, q, index, "이어가던 작업의 완료 상태를 확인할 수 없습니다. 채팅을 확인해 주세요.")
}

func (w *WebChat) blockQueueContinuation(id string, q []webQueuedInput, index int, detail string) error {
	q[index].State, q[index].Detail = "blocked", detail
	return w.saveOwnedQueue(id, q)
}

// A resumed native goal can start its own turns. Keep its queue gate until
// the goal completes, including idle gaps between those turns.
func (w *WebChat) checkQueuedGoal(ctx context.Context, target *webConnection, id string, q []webQueuedInput, index int) error {
	next := &q[index]
	goal, err := target.client.Goal(ctx, id)
	if err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	if !next.ResumeGoal.matches(goal) {
		return w.blockQueueContinuation(id, q, index, "이어가던 목표가 바뀌었습니다. 채팅을 확인해 주세요.")
	}
	if goal.Status == "complete" {
		return w.saveOwnedQueue(id, slices.Delete(q, index, index+1))
	}
	detail := ""
	if goal.Status != "active" {
		detail = "목표가 완료되기를 기다리고 있습니다. 현재 목표 상태를 확인해 주세요."
	}
	if next.State == "running" && next.Detail == detail {
		return nil
	}
	next.State, next.Detail = "running", detail
	return w.saveOwnedQueue(id, q)
}

func (w *WebChat) startQueuedInput(ctx context.Context, owner *webInputOwner, id string, q []webQueuedInput) error {
	if err := w.verifyMemberWriter(id, owner); err != nil {
		return err
	}
	index := nextWebQueuedInput(q)
	if index < 0 {
		return nil
	}
	next := &q[index]
	if next.Principal != "" {
		grant, err := readWebAssignment(w.c, next.Principal)
		if err != nil || grant == nil || !grant.ownsWriter(id, owner) || (len(next.Skills) != 0 && !grant.ExternalTools) {
			return w.noteQueueWait(id, q, index, errWebMemberPermissions)
		}
	} else if assignedProject(ctx) != nil {
		return nil
	}
	if next.GUIWriter != nil {
		return nil // Only the verified GUI may consume this entry.
	}
	if next.State != "pending" || next.Identity != queueLoginKey(owner.web) {
		return nil
	}
	if next.ResumeGoal != nil {
		if err := w.verifyLogin(ctx, owner.web); err != nil {
			return w.noteQueueWait(id, q, index, err)
		}
		if err := w.verifyInputOwner(ctx, owner, id, false); err != nil {
			return w.noteQueueWait(id, q, index, err)
		}
		err := w.checkQueuedGoal(ctx, owner.web, id, q, index)
		if err == nil && next.ResumeGoal != nil && next.State == "running" && next.Detail == "" {
			w.rememberAccount(id, owner.web.account)
		}
		return err
	}
	delivery, err := owner.delivery(ctx, id)
	if err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	if delivery.State != "idle" {
		return w.noteQueueWait(id, q, index, nil)
	}
	if err := w.verifyLogin(ctx, owner.web); err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	if next.Goal {
		if _, err := readGoalForChange(ctx, owner.client, id, next.Text); err != nil {
			return w.noteQueueWait(id, q, index, err)
		}
	}
	if next.ResumeFrom != "" {
		turns, err := recentWebTurns(ctx, owner.client, id, 1)
		if err != nil {
			return w.noteQueueWait(id, q, index, err)
		}
		if len(turns) != 1 || turns[0].ID != next.ResumeFrom {
			return w.blockQueueContinuation(id, q, index, "이어갈 작업이 바뀌었습니다. 채팅을 확인해 주세요.")
		}
		switch turns[0].Status {
		case "completed":
			return w.saveOwnedQueue(id, slices.Delete(q, index, index+1))
		case "interrupted":
		case "inProgress":
			return w.noteQueueWait(id, q, index, errors.New("이전 작업의 중단이 이력에 반영되기를 기다리고 있습니다."))
		default:
			return w.blockQueueContinuation(id, q, index, "이전 작업의 중단 결과를 확인해 주세요.")
		}
	}
	// Previously queued native items stay in their original queue. If the
	// interruption left that queue idle, finish its earlier head first.
	native, err := readWebQueue(ctx, owner.client, id)
	if err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	if len(native.Data) > 0 {
		if next.ResumeFrom != "" {
			return w.blockQueueContinuation(id, q, index, "원래 창의 Codex 대기 입력을 먼저 확인해 주세요.")
		}
		return w.startEarlierNativeInput(ctx, owner, id, q, index, native.Data[0])
	}
	p := webParams{Thread: id, Text: next.Text, Goal: next.Goal, Plan: next.Plan, Model: next.Model, Effort: next.Effort, ServiceTier: next.ServiceTier, Mode: "immediate",
		UploadIDs: webUploadIDs(next.Uploads)}
	if err := w.prepareUploads(&p); err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	for _, skill := range next.Skills {
		p.SkillIDs = append(p.SkillIDs, skill.ID)
	}
	if err := w.preparePrompt(ctx, owner.web, &p); err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	next.State, next.Detail = "sending", ""
	if err := w.saveOwnedQueue(id, q); err != nil {
		return err
	}
	r := Request{Operation: strings.TrimPrefix(next.ID, webQueueID), memberMessageID: next.MemberMessageID}
	if p.Goal {
		_, err = w.deliverGoal(ctx, owner, owner.web, r, p)
	} else {
		var reply map[string]any
		reply, err = w.startWebTurn(ctx, owner, owner.web, r, p)
		if err == nil && next.ResumeFrom != "" {
			next.State, next.ResumedTurn = "running", reply["turn_id"].(string)
			return w.saveOwnedQueue(id, q)
		}
	}
	return w.finishQueuedInput(id, q, index, err)
}

func (w *WebChat) finishQueuedInput(id string, q []webQueuedInput, index int, err error) error {
	next := &q[index]
	if err != nil {
		switch {
		case errors.Is(err, errWebInputUnconfirmed):
			next.Detail = "전송 결과를 확인하지 못했습니다. 채팅을 확인해 주세요."
		case errors.Is(err, errWebUnfinishedGoal):
			next.State, next.Detail = "pending", errWebUnfinishedGoal.Error()
		case errors.Is(err, errWebInputWriterNotSent):
			next.State, next.Detail = "pending", "채팅의 실행 연결을 다시 확인한 뒤 자동으로 전송합니다."
		default:
			next.State, next.Detail = "blocked", cr.SafeText(err.Error())
		}
		return w.saveOwnedQueue(id, q)
	}
	return w.saveOwnedQueue(id, slices.Delete(q, index, index+1))
}

// A queued GUI message stays editable here while its original GUI is busy.
// Persist the attempt before crossing into the official native queue.
func (w *WebChat) dispatchGUIQueue(ctx context.Context, c *webConnection, id string, q []webQueuedInput, index int) error {
	next := &q[index]
	writer := *next.GUIWriter
	home := config.Expand(w.c.Runtime.SharedCodexHome)
	if !sameProcess(ctx, writer) {
		return w.noteQueueWait(id, q, index, errors.New("원래 GUI 연결이 종료됐습니다. 큐에서 꺼내 다시 보낼 수 있습니다."))
	}
	switch w.readWebProcessActivity(ctx, home, id, writer).State {
	case "running":
		return w.noteQueueWait(id, q, index, nil)
	case "idle":
	default:
		return w.noteQueueWait(id, q, index, errors.New("GUI 작업이 끝났는지 확인 중입니다."))
	}
	native, err := readWebQueue(ctx, c.client, id)
	if err != nil || len(native.Data) > 0 {
		return w.noteQueueWait(id, q, index, err)
	}
	if err := w.verifyGUIQueueWriter(ctx, home, id, writer); err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	p := webParams{Thread: id, Text: next.Text, UploadIDs: webUploadIDs(next.Uploads)}
	if err := w.prepareUploads(&p); err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	next.State, next.Detail = "sending", ""
	if err := w.saveOwnedQueue(id, q); err != nil {
		return err
	}
	_, err = queueWebInput(ctx, c.client, Request{Operation: strings.TrimPrefix(next.ID, webQueueID)}, p)
	return w.finishQueuedInput(id, q, index, err)
}

func (w *WebChat) startEarlierNativeInput(ctx context.Context, owner *webInputOwner, id string, q []webQueuedInput, index int, first json.RawMessage) error {
	var entry struct{ ID string }
	if json.Unmarshal(first, &entry) != nil || entry.ID == "" {
		return w.noteQueueWait(id, q, index, errors.New("기존 대기 입력을 확인할 수 없습니다."))
	}
	if err := w.verifyInputOwner(ctx, owner, id, true); err != nil {
		return w.noteQueueWait(id, q, index, err)
	}
	// Persist the attempt before touching the native queue. A lost result
	// leaves the native input and the new web input available for inspection.
	q[index].State, q[index].Detail = "blocked", earlierNativeQueueUnconfirmed
	if err := w.saveOwnedQueue(id, q); err != nil {
		return err
	}
	var reply struct{ Turn cr.Turn }
	err := callWebInput(ctx, owner.client, "thread/queue/start", map[string]any{"threadId": id, "queuedSubmissionId": entry.ID}, &reply)
	if err != nil || reply.Turn.ID == "" {
		return nil
	}
	q[index].State, q[index].Detail = "pending", ""
	return w.saveOwnedQueue(id, q)
}

func (w *WebChat) ownedQueueDisplay(id string) ([]json.RawMessage, error) {
	q, err := w.readOwnedQueue(id)
	if err != nil {
		return nil, err
	}
	items := make([]json.RawMessage, 0, len(q))
	for _, input := range q {
		b, err := json.Marshal(map[string]any{"id": input.ID, "input": cr.TextInput(input.Text), "account": input.Account,
			"state": input.State, "detail": input.Detail, "skills": input.Skills, "uploads": input.Uploads,
			"goal": input.Goal, "plan": input.Plan, "gui": input.GUIWriter != nil, "continuation": input.ResumeFrom != "",
			"blocksFollowing": input.blocksFollowing(), "owned": true})
		if err != nil {
			return nil, err
		}
		items = append(items, b)
	}
	return items, nil
}

func (w *WebChat) changeOwnedQueue(ctx context.Context, target *webConnection, method string, p webParams) (any, error) {
	q, err := w.readOwnedQueue(p.Thread)
	if err != nil {
		return nil, err
	}
	index := slices.IndexFunc(q, func(input webQueuedInput) bool { return input.ID == p.Queued })
	if index == -1 {
		return nil, errWebQueueGone
	}
	if p.ExpectedText == nil || q[index].Text != *p.ExpectedText {
		return nil, errWebQueueChanged
	}
	entry := q[index]
	if grant := assignedProject(ctx); grant != nil && entry.Principal != grant.principal {
		return nil, errWebMemberPermissions
	}
	if entry.ResumeFrom != "" && (method != "web.queueCancel" || entry.State == "pending" || entry.State == "running" && entry.Detail == "") {
		return nil, errors.New("이전 작업의 이어가기 상태는 채팅에서 확인해 주세요.")
	}
	result := map[string]any{"queued_id": p.Queued}
	if method == "web.queueCancel" {
		result["deleted"], result["check_history"] = true, q[index].State == "sending"
		q = slices.Delete(q, index, index+1)
	} else {
		if p.Mode != "" || p.SwitchAccount {
			if err := w.changeOwnedQueueState(ctx, target, &q[index], p); err != nil {
				return nil, err
			}
			result["updated"] = true
			return result, w.saveOwnedQueue(p.Thread, q)
		}
		if entry.State == "sending" || entry.State == "blocked" && entry.blocksFollowing() {
			return nil, errWebQueueUncertain
		}
		p.Goal, p.Plan = q[index].Goal, q[index].Plan
		p.uploads = entry.Uploads
		if err := normalizeWebPrompt(&p); err != nil {
			return nil, err
		}
		member, err := webThreadMember(w.c, p.Thread)
		if err != nil {
			return nil, err
		}
		if (member != "" || entry.Principal != "") && (p.Goal || p.Plan) {
			return nil, errWebMemberPermissions
		}
		if entry.GUIWriter != nil && (p.Goal || p.Plan) {
			return nil, errors.New("GUI 대기 입력은 일반 메시지로 수정할 수 있습니다.")
		}
		q[index].Text, q[index].Goal, q[index].Plan = p.Text, p.Goal, p.Plan
		if q[index].State != "held" && q[index].State != "paused" {
			q[index].State, q[index].Detail = "pending", ""
		}
		result["updated"] = true
	}
	return result, w.saveOwnedQueue(p.Thread, q)
}

func (w *WebChat) changeOwnedQueueState(ctx context.Context, target *webConnection, entry *webQueuedInput, p webParams) error {
	switch {
	case p.Mode == "pause" && !p.SwitchAccount && entry.State == "pending":
		entry.State = "paused"
	case p.Mode == "resume" && !p.SwitchAccount && entry.State == "paused":
		if entry.GUIWriter == nil && entry.Identity != queueLoginKey(target) {
			return errors.New("이 입력을 등록한 계정을 선택한 뒤 재개해 주세요.")
		}
		entry.State = "pending"
	case p.Mode == "" && p.SwitchAccount && entry.State == "held":
		member, err := webThreadMember(w.c, p.Thread)
		if err != nil {
			return err
		}
		if member != "" || entry.Principal != "" || (p.Principal != "" && p.Principal != webPrimaryUser) {
			return errWebMemberPermissions
		}
		if err := w.verifyLogin(ctx, target); err != nil {
			return err
		}
		if entry.Model != "" {
			if err := target.validateTurnModel(ctx, entry.Model, entry.Effort); err != nil {
				return err
			}
		}
		entry.Account, entry.Identity = w.queueAccount(target), queueLoginKey(target)
		entry.GUIWriter, entry.State, entry.Detail = nil, "pending", ""
	default:
		return errWebQueueChanged
	}
	return nil
}
