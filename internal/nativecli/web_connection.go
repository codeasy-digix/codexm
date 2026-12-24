package nativecli

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"

	"github.com/codeasy-digix/codexm/internal/accounts"
	"github.com/codeasy-digix/codexm/internal/config"
	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

var errWebLoginDraining = errors.New("기존 작업과 대기 입력이 끝나면 웹 계정을 자동으로 갱신합니다. 새 작업은 잠시 뒤 보내 주세요.")

func (w *WebChat) connection(ctx context.Context, account string) (*webConnection, error) {
	return w.chatConnection(ctx, account, false)
}

func (w *WebChat) chatConnection(ctx context.Context, account string, member bool) (*webConnection, error) {
	if account == "" {
		account = "default"
	}
	slot := account
	var toolMember string
	var workspaceTools bool
	if member {
		if !w.webOnly {
			return nil, errWebMemberPermissions
		}
		slot = webMemberSlot
		if grant := assignedProject(ctx); grant != nil {
			account = grant.executionAccount()
			if grant.Account != "" {
				slot += ":" + account
				if toolMember = grant.toolMember(); toolMember != "" {
					slot += ":tools:" + toolMember
					workspaceTools = grant.WorkspaceTools
					if workspaceTools {
						slot += ":workspace"
					}
				}
			}
		} else if account != "default" {
			return nil, errWebMemberPermissions
		}
	}
	if account != "default" {
		if err := accounts.ValidateNativeAccount(w.c, account); err != nil {
			return nil, err
		}
		if slices.Contains(w.c.AccountRegistry.Removed, account) {
			return nil, errors.New("selected account was removed")
		}
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := w.ctx.Err(); err != nil {
		return nil, err
	}
	identity := accounts.InspectIdentity(w.c, account)
	if grant := assignedProject(ctx); grant != nil && grant.Account != "" && identity.Key == "" {
		return nil, errors.New("지정된 Codex 계정의 로그인을 확인해 주세요.")
	}
	if old := w.connections[slot]; w.webOnly && old != nil && old.inUse == 0 {
		select {
		case <-old.client.ProcessDone:
			delete(w.connections, slot)
		default:
		}
	}
	if old := w.connections[slot]; old != nil {
		changed := old.login.Revision != identity.Revision
		if !old.retiring && changed && old.inUse == 0 && !time.Now().Before(old.checkAfter) {
			old.checkAfter = time.Now().Add(time.Second)
			if old.drained(ctx) {
				old.retiring = true
				old.client.Close() // EOF only; this is a verified idle web-owned child.
			}
		}
		if !old.retiring {
			select {
			case <-old.client.Done:
				return nil, errors.New("official server disconnected; inspect unfinished web work")
			default:
				old.inUse++
				return old, nil
			}
		}
		select {
		case <-old.client.ProcessDone:
			delete(w.connections, slot)
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(2 * time.Second):
			return nil, errors.New("웹 계정을 갱신 중입니다. 잠시 뒤 다시 시도해 주세요.")
		}
		identity = accounts.InspectIdentity(w.c, account)
	}

	// Pin managed defaults to their existing named home. A switch of the native
	// symlink cannot make the old web child read or refresh a different login.
	runtimeAccount := account
	if account == "default" {
		if linked := accounts.LinkedNativeDefault(w.c); linked != "" {
			runtimeAccount = linked
		}
	}
	if runtimeAccount != "default" {
		if err := cr.EnsureAccountHome(w.c, runtimeAccount); err != nil {
			return nil, err
		}
	}
	r, err := Resolver(w.c)
	if err != nil {
		return nil, err
	}
	home := config.Expand(w.c.Runtime.SharedCodexHome)
	shared, _ := json.Marshal(home)
	args := []string{"--no-daemon", "-c", "sqlite_home=" + string(shared), "-c", `cli_auth_credentials_store="file"`}
	if workspaceTools {
		// The official app-server starts the code-mode host before loading a thread.
		args = append(args, "-c", "features.code_mode_host=true")
	}
	if !member {
		args = append(args, "-c", "features.default_mode_request_user_input=true")
		if marketplace := webComputerUseMarketplace(w.c, runtimeAccount); marketplace != "" {
			args = append(args, "-c", marketplace)
		}
	}
	// Both web modes can explicitly release a chat by unsubscribing.
	// Always verify the actual writer release after the last subscriber leaves.
	args = append(args, "-c", "thread_unload_delay_secs=0")
	cmd := exec.Command(r.Binary, append(args, "app-server", "--listen", "stdio://")...)
	// A foreground web launch can inherit the desktop's originator. Let the
	// app-server use its initialized CodexM identity for new web chats.
	cmd.Env = slices.DeleteFunc(environment(w.c, runtimeAccount), func(s string) bool {
		return strings.HasPrefix(s, "CODEX_INTERNAL_ORIGINATOR_OVERRIDE=")
	})
	cmd.Dir = home
	if err := os.MkdirAll(home, 0700); err != nil {
		return nil, err
	}
	if member {
		isolated, err := prepareMemberHome(w.c, runtimeAccount, toolMember)
		if err != nil {
			return nil, err
		}
		cmd.Env = slices.DeleteFunc(cmd.Env, func(s string) bool { return strings.HasPrefix(s, "CODEX_HOME=") })
		if toolMember != "" {
			// Keep host-level skill and configuration discovery out of this runtime.
			cmd.Env = slices.DeleteFunc(cmd.Env, func(s string) bool { return strings.HasPrefix(s, "HOME=") })
			cmd.Env = append(cmd.Env, "HOME="+isolated)
		}
		cmd.Env = append(cmd.Env, "CODEX_HOME="+isolated)
		cmd.Dir = isolated
	}
	initCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	client, err := cr.StartStdio(initCtx, cmd)
	if err != nil {
		return nil, err
	}
	process, err := inspectProcess(ctx, cmd.Process.Pid)
	if err != nil {
		client.Close()
		return nil, err
	}
	if accounts.InspectIdentity(w.c, account).Revision != identity.Revision {
		client.Close()
		return nil, errors.New("연결하는 동안 저장된 계정이 바뀌었습니다. 다시 시도해 주세요.")
	}
	w.generation++
	c := &webConnection{client: client, process: process, account: account, loginName: runtimeAccount, login: identity,
		generation: w.generation, stateDir: w.c.StateDir(), inUse: 1, pending: map[string]cr.Message{}, memberRuntime: member, toolMember: toolMember}
	w.connections[slot] = c
	go c.events(w.ctx)
	return c, nil
}

func (w *WebChat) releaseConnection(c *webConnection) {
	w.mu.Lock()
	c.inUse--
	w.mu.Unlock()
}

func (w *WebChat) loginChanged(c *webConnection) bool {
	return accounts.InspectIdentity(w.c, c.account).Revision != c.login.Revision
}

// Use authoritative server state rather than the browser, an idle event, or
// writer-file presence. Another loaded chat can still be active on this child.
func (c *webConnection) drained(ctx context.Context) bool {
	select {
	case <-c.client.ProcessDone:
		return true
	default:
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	c.mu.Lock()
	pending := len(c.pending)
	c.mu.Unlock()
	if pending != 0 {
		return false
	}
	loaded, err := webLoadedThreads(ctx, c.client)
	if err != nil {
		return false
	}
	for id := range loaded {
		var queue struct{ Data []json.RawMessage }
		err := c.client.Call(ctx, "thread/queue/list", map[string]any{"threadId": id, "limit": 1}, &queue)
		if err != nil || len(queue.Data) != 0 {
			return false
		}
		thread, err := c.client.Read(ctx, id, false)
		if err != nil || thread.ID != id || thread.Status.Type != "idle" {
			return false
		}
	}
	return true
}

func webLoadedThreads(ctx context.Context, client *cr.Client) (map[string]struct{}, error) {
	result := map[string]struct{}{}
	cursor := ""
	seen := map[string]bool{}
	for range 100 {
		var page struct {
			Data       []string
			NextCursor string
		}
		args := map[string]any{"limit": 100}
		if cursor != "" {
			args["cursor"] = cursor
		}
		if err := client.Call(ctx, "thread/loaded/list", args, &page); err != nil {
			return nil, err
		}
		for _, id := range page.Data {
			result[id] = struct{}{}
		}
		if page.NextCursor == "" {
			return result, nil
		}
		if seen[page.NextCursor] {
			return nil, errors.New("official loaded-thread cursor did not advance")
		}
		cursor = page.NextCursor
		seen[cursor] = true
	}
	return nil, errors.New("official loaded-thread listing exceeded the page limit")
}
