package nativecli

import (
	"context"
	"crypto/rand"
	"errors"
	"strings"
	"time"

	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

// Tickets contain no live clients, credentials or prompt content. A generation
// identifies one stdio child even if a login changes or a PID is reused.
type webQuitTarget struct {
	thread, latest string
	active         bool
	pid            int
	generation     uint64
}

type webQuitTicket struct {
	token   string
	expires time.Time
	targets []webQuitTarget
}

var errWebQuitDraft = errors.New("아직 저장되지 않은 새 채팅입니다.")

// Check the last turn even for idle chats, so a new turn completed while the
// dialog was open invalidates the old confirmation. Do not consume or suspend
// inputs belonging to the native queue. Only the CodexM queue can be paused.
func webQuitState(ctx context.Context, c *webConnection, id string) (webQuitTarget, error) {
	var target webQuitTarget
	thread, err := c.client.Read(ctx, id, false)
	if err != nil || thread.ID != id {
		return target, errWebExitOwner
	}
	turns, err := recentWebTurns(ctx, c.client, id, 1)
	var rpc *cr.RPCError
	if thread.Status.Type == "idle" && ((err == nil && len(turns) == 0) ||
		(errors.As(err, &rpc) && rpc.Code == -32600 && strings.Contains(rpc.Message, "not materialized yet"))) {
		return target, errWebQuitDraft
	}
	if err != nil || len(turns) != 1 || turns[0].ID == "" {
		return target, errWebExitOwner
	}
	active := thread.Status.Type == "active"
	switch turns[0].Status {
	case "inProgress":
		if !active {
			return target, errWebExitOwner
		}
	case "completed", "failed", "interrupted":
		if thread.Status.Type != "idle" && thread.Status.Type != "systemError" {
			return target, errWebExitOwner
		}
	default:
		return target, errWebExitOwner
	}
	queue, err := readWebQueue(ctx, c.client, id)
	if err != nil || len(queue.Data) != 0 {
		return target, errWebExitOwner
	}
	return webQuitTarget{thread: id, latest: turns[0].ID, active: active, pid: c.process.PID, generation: c.generation}, nil
}

func (w *WebChat) leaseExistingConnections() ([]*webConnection, func()) {
	// Never open a connection to enumerate chats. Pin the existing children
	// just for this read, without holding the registry lock across RPCs.
	w.mu.Lock()
	var live []*webConnection
	for _, c := range w.connections {
		if c.retiring {
			continue
		}
		select {
		case <-c.client.ProcessDone:
			continue
		default:
		}
		c.inUse++
		live = append(live, c)
	}
	w.mu.Unlock()
	return live, func() {
		for _, c := range live {
			w.releaseConnection(c)
		}
	}
}

func (w *WebChat) previewWebQuit(ctx context.Context, browser string) (any, error) {
	w.mu.Lock()
	delete(w.quitTickets, browser)
	w.mu.Unlock()
	live, release := w.leaseExistingConnections()
	defer release()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var targets []webQuitTarget
	active, drafts, skipped := 0, 0, 0
	for _, c := range live {
		loaded, err := webLoadedThreads(ctx, c.client)
		if err != nil {
			return nil, errors.New("CodexM 연결 목록을 확인하지 못했습니다. 종료하지 않았습니다.")
		}
		for id := range loaded {
			if !threadID.MatchString(id) || w.guiTransferActive(id) {
				skipped++
				continue
			}
			target, err := webQuitState(ctx, c, id)
			if errors.Is(err, errWebQuitDraft) {
				drafts++
				continue
			}
			if err != nil || w.verifyOwner(ctx, c, id, true) != nil {
				skipped++
				continue
			}
			if target.active {
				active++
			}
			targets = append(targets, target)
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	now := time.Now()
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.quitTickets == nil {
		w.quitTickets = make(map[string]webQuitTicket)
	}
	for key, ticket := range w.quitTickets {
		if !now.Before(ticket.expires) {
			delete(w.quitTickets, key)
		}
	}
	token := ""
	if len(targets) > 0 {
		token = rand.Text()
		w.quitTickets[browser] = webQuitTicket{token, now.Add(time.Minute), targets}
	}
	return map[string]any{"confirmation": token, "total": len(targets), "active": active, "drafts": drafts, "skipped": skipped}, nil
}

func (w *WebChat) quitWebChats(ctx context.Context, r Request, confirmation string) (any, error) {
	w.mu.Lock()
	ticket, ok := w.quitTickets[r.Owner]
	if !ok || ticket.token != confirmation || !time.Now().Before(ticket.expires) {
		w.mu.Unlock()
		return nil, errors.New("종료 확인이 만료됐습니다. CodexM 종료에서 다시 확인해 주세요.")
	}
	delete(w.quitTickets, r.Owner)
	w.mu.Unlock()

	// One attempt per confirmed chat. A timeout is an unverified outcome,
	// never permission to replay an interrupt or escalate to process signals.
	released := 0
	for _, target := range ticket.targets {
		if ctx.Err() != nil {
			break
		}
		p := webParams{Thread: target.thread, Principal: webPrimaryUser}
		if target.active {
			p.Turn = target.latest
		}
		attempt, cancel := context.WithTimeout(ctx, 30*time.Second)
		_, err := w.exitThread(attempt, r, p, &target)
		cancel()
		if err == nil {
			released++
		}
	}
	return map[string]int{"released": released, "unverified": len(ticket.targets) - released}, nil
}
