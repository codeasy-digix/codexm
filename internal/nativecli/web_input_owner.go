package nativecli

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/codeasy-digix/codexm/internal/config"
	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

type webDelivery struct {
	State  string `json:"state"`
	TurnID string `json:"turnId,omitempty"`
	GUI    bool   `json:"gui,omitempty"`
}

type webInputOwner struct {
	client      *cr.Client
	web         *webConnection
	pid         int
	incarnation string
	release     func()
}

var errWebForeignInput = errors.New("이 채팅을 실행하는 창에 연결할 수 없습니다. 입력은 전송되지 않았습니다.")

const legacyWriterDeadline = "cannot verify writer: context deadline exceeded"

var errWebWriterDeadline = errors.New(legacyWriterDeadline)
var errWebInputWriterNotSent = errors.New("채팅의 실행 연결 확인이 지연돼 입력을 보내지 못했습니다. 작성한 내용은 그대로 있습니다.")

func webWriterPIDs(ctx context.Context, home, id string) ([]int, error) {
	if threadID.MatchString(id) && ctx.Err() == nil {
		file := filepath.Join(home, "thread-writer-locks", id+".lock")
		if pids, ok := nativeWebFilePIDs(ctx, file, false); ok {
			return pids, nil
		}
	}
	pids, err := writerProcesses(ctx, home, id)
	if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
		// A full process scan can take longer than the short foreground probe
		// under load. Retry only this read, with time to finish the scan.
		pids, err = writerProcessesWithin(ctx, home, id, 15*time.Second)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return nil, errWebWriterDeadline
	}
	if os.IsNotExist(err) {
		err = nil
	}
	return pids, err
}

// Only use at a boundary before any prompt or goal has been submitted.
func beforeWebInput(err error) error {
	if errors.Is(err, errWebWriterDeadline) {
		return errWebInputWriterNotSent
	}
	return err
}

// Take a short-lived client lease, not the chat's writer lock. Only the native
// server already holding that lock can authorize direct input.
func (w *WebChat) openInputOwner(ctx context.Context, id string, pid int) (*webInputOwner, error) {
	return w.openInputOwnerFor(ctx, id, pid, !w.webOnly)
}

func (w *WebChat) openInputOwnerFor(ctx context.Context, id string, pid int, external bool) (*webInputOwner, error) {
	incarnation, err := cr.NativeProcessIdentity(pid)
	if err != nil {
		return nil, err
	}
	target := &webInputOwner{pid: pid, incarnation: incarnation}
	target.client, target.web, target.release = w.leaseWebWriter(ctx, pid)
	if target.client == nil {
		if !external {
			return nil, errWebForeignInput
		}
		target.client, err = w.dialExternalWriter(ctx, pid)
		if err != nil {
			return nil, err
		}
		target.release = func() { target.client.Close() }
	}
	loaded, err := webLoadedThreads(ctx, target.client)
	if _, found := loaded[id]; err != nil || !found {
		target.release()
		return nil, errWebForeignInput
	}
	return target, nil
}

func (w *WebChat) leaseWebWriter(ctx context.Context, pid int) (*cr.Client, *webConnection, func()) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, c := range w.connections {
		if c.process.PID == pid && !c.retiring && sameProcess(ctx, c.process) {
			c.inUse++
			return c.client, c, func() { w.releaseConnection(c) }
		}
	}
	return nil, nil, nil
}

func (w *WebChat) dialExternalWriter(ctx context.Context, pid int) (*cr.Client, error) {
	process, err := inspectProcess(ctx, pid)
	if err != nil {
		return nil, err
	}
	argv, err := processArguments(pid)
	if err != nil {
		return nil, err
	}
	command, known := nativeCommand(argv)
	if !known || command != "app-server" {
		return nil, errWebForeignInput
	}
	paths := webListenSockets(argv)
	home := config.Expand(w.c.Runtime.SharedCodexHome)
	homes := []string{home}
	root := config.Expand(w.c.Runtime.AccountsDir)
	if names, err := os.ReadDir(root); err == nil {
		for _, name := range names {
			if name.IsDir() && config.Nickname.MatchString(name.Name()) && len(homes) < 65 {
				homes = append(homes, filepath.Join(root, name.Name()))
			}
		}
	}
	executable, err := filepath.EvalSymlinks(process.Executable)
	if err != nil || !filepath.IsAbs(executable) {
		return nil, errWebForeignInput
	}
	r, _ := Resolver(w.c)
	want, _ := filepath.EvalSymlinks(r.Binary)
	trusted := want != "" && want == executable
	if r.Managed && !trusted {
		// The private launch target and the user's official PATH install have
		// distinct paths. An external listener still needs the same PID proof.
		installed, err := cr.LocateInstalled(w.c)
		trusted = err == nil && installed.Binary == executable
	}
	for _, dir := range homes {
		paths = append(paths, filepath.Join(dir, "app-server-control", "app-server-control.sock"))
		managed, err := filepath.EvalSymlinks(filepath.Join(dir, "packages", "app-server-daemon", "current", "bin", "codex"))
		trusted = trusted || (err == nil && managed == executable)
	}
	seen := make(map[string]bool, len(paths))
	for _, name := range paths {
		socket, err := filepath.EvalSymlinks(name)
		if err != nil || seen[socket] {
			continue
		}
		seen[socket] = true
		info, err := os.Stat(socket)
		if err != nil || info.Mode()&os.ModeSocket == 0 {
			continue
		}
		if !trusted {
			bundle, _, found := strings.Cut(executable, ".app/Contents/")
			if !found || filepath.Base(executable) != "codex" || verifyGUIApp(ctx, bundle+".app") != nil {
				return nil, errWebForeignInput
			}
			trusted = true
		}
		// Authenticate the listener itself before initialize, even if this is
		// an official control path now pointing at a different running server.
		client, err := cr.DialUnixWriter(ctx, socket, pid)
		if err == nil {
			return client, nil
		}
		if ctx.Err() != nil {
			break
		}
	}
	return nil, errWebForeignInput
}

func webListenSockets(args []string) []string {
	var sockets []string
	for i, arg := range args {
		name, value, hasValue := strings.Cut(arg, "=")
		if name != "--listen" {
			continue
		}
		if !hasValue && i+1 < len(args) {
			value = args[i+1]
		}
		path, unix := strings.CutPrefix(value, "unix://")
		if unix && filepath.IsAbs(path) {
			sockets = append(sockets, path)
		}
	}
	return sockets
}

func (o *webInputOwner) delivery(ctx context.Context, id string) (webDelivery, error) {
	thread, err := o.client.Read(ctx, id, false)
	if err != nil {
		return webDelivery{}, err
	}
	if thread.ID != id {
		return webDelivery{}, errors.New("app-server returned a different chat")
	}
	switch thread.Status.Type {
	case "idle":
		return webDelivery{State: "idle"}, nil
	case "active", "systemError":
	default:
		return webDelivery{State: "unavailable"}, nil
	}
	if len(thread.Status.ActiveFlags) != 0 {
		return webDelivery{State: "waiting"}, nil
	}
	turns, err := recentWebTurns(ctx, o.client, id, 1)
	if err != nil {
		return webDelivery{}, err
	}
	if len(turns) != 1 || turns[0].ID == "" {
		return webDelivery{State: "unavailable"}, nil
	}
	if thread.Status.Type == "systemError" {
		switch turns[0].Status {
		case "completed", "failed", "interrupted":
			// A failed turn can leave the thread in systemError after it
			// has stopped. The writer can accept a fresh turn on this ID.
			return webDelivery{State: "idle"}, nil
		}
	} else if turns[0].Status == "inProgress" {
		return webDelivery{State: "ready", TurnID: turns[0].ID}, nil
	}
	return webDelivery{State: "unavailable"}, nil
}

func recentWebTurns(ctx context.Context, client *cr.Client, id string, limit int) ([]cr.Turn, error) {
	var page struct{ Data []cr.Turn }
	args := map[string]any{"threadId": id, "limit": limit, "sortDirection": "desc", "itemsView": "notLoaded"}
	err := client.Call(ctx, "thread/turns/list", args, &page)
	return page.Data, err
}

// Only a normal send on our existing official stdio connection can use
// the scoped check. Transfers, interrupts and foreign writers still use
// the complete writer set. Never use cached sidebar activity as authority.
func (w *WebChat) verifyWebSendOwner(ctx context.Context, owner *webInputOwner, id string, allowFree bool) error {
	c := owner.web
	home := config.Expand(w.c.Runtime.SharedCodexHome)
	if !w.webOnly || c == nil || c.client != owner.client || c.process.PID != owner.pid ||
		c.process.Parent != os.Getpid() || owner.pid <= 1 || !threadID.MatchString(id) || !cr.WriterBusy(home, id) {
		return w.verifyInputOwner(ctx, owner, id, allowFree)
	}
	file := filepath.Join(home, "thread-writer-locks", id+".lock")
	info, err := os.Lstat(file)
	if err != nil || !info.Mode().IsRegular() {
		return errWebForeignInput
	}
	pids, ok := nativeWebFilePIDs(ctx, file, true)
	if !ok {
		pids, err = writerProcessesForPID(ctx, home, id, owner.pid)
		if err != nil || len(pids) == 0 {
			// The lock was occupied at entry. A later empty result is not
			// proof that this is an unpersisted draft.
			return w.verifyInputOwner(ctx, owner, id, false)
		}
	}
	if len(pids) != 1 || pids[0] != owner.pid {
		return errWebForeignInput
	}
	loaded, err := webLoadedThreads(ctx, c.client)
	if err != nil {
		return err
	}
	after, statErr := os.Lstat(file)
	current, processErr := cr.NativeProcessIdentity(owner.pid)
	if _, found := loaded[id]; !found || statErr != nil || !os.SameFile(info, after) ||
		processErr != nil || current != owner.incarnation || !cr.WriterBusy(home, id) {
		return errWebForeignInput
	}
	return ctx.Err()
}

func (w *WebChat) verifyInputOwner(ctx context.Context, owner *webInputOwner, id string, allowFree bool) error {
	pids, err := webHandoffWriters(ctx, config.Expand(w.c.Runtime.SharedCodexHome), id)
	if err != nil {
		return err
	}
	if !(len(pids) == 1 && pids[0] == owner.pid || allowFree && len(pids) == 0) {
		return errors.New("채팅의 실행 연결이 바뀌었습니다. 상태를 다시 확인해 주세요.")
	}
	incarnation, err := cr.NativeProcessIdentity(owner.pid)
	if err != nil || incarnation != owner.incarnation {
		return errors.New("채팅의 실행 연결이 바뀌었습니다. 상태를 다시 확인해 주세요.")
	}
	return nil
}

func (w *WebChat) externalDelivery(ctx context.Context, id string, pids []int) webDelivery {
	unavailable := webDelivery{State: "unavailable"}
	if len(pids) != 1 {
		return unavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if gui := w.guiRelayDelivery(ctx, id, pids[0], unavailable); gui.GUI {
		return gui
	}
	o, err := w.openInputOwnerFor(ctx, id, pids[0], true)
	if err != nil {
		return unavailable
	}
	defer o.release()
	result, err := o.delivery(ctx, id)
	if err != nil {
		return unavailable
	}
	return result
}
