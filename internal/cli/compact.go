package cli

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/codeasy-digix/codexm/internal/accounts"
	"github.com/codeasy-digix/codexm/internal/catalog"
	"github.com/codeasy-digix/codexm/internal/config"
	"github.com/codeasy-digix/codexm/internal/nativecli"
	"github.com/codeasy-digix/codexm/internal/shellinit"
	"github.com/codeasy-digix/codexm/internal/webbundle"
	"github.com/codeasy-digix/codexm/internal/webhost"
	"golang.org/x/term"
)

const compactHelp = `codexm — local chats, accounts, official Codex CLI

codexm                                      TUI: Enter resumes; Right details; F2 settings
codexm list [--json] [--archived]             Chats across every local project
codexm resume THREAD --account NAME          Resume or reconnect to a matching live CLI
codexm resume THREAD --account NAME --continue  Resume and submit one continuation
codexm handoff THREAD --account NAME [--if-low 5]  Replace this chat's codexm-owned CLI
codexm handoff-status THREAD                 Read the last requested handoff result
codexm usage [--account NAME|--all] [--model MODEL]  Read live 5h/week limits as JSON
codexm resume THREAD --account NAME --terminal  Open a named tmux terminal
codexm account [NAME] [--login|--set-default]  Native account selection (unchanged)
codexm accounts [--json]                     Shared account catalog and presentation
codexm migrate-toolbar [--apply]              Preview/import legacy menu accounts once
codexm terminal SESSION                     Attach to an existing named CLI terminal
codexm app [DIRECTORY]                       Create a chat in CodexM Web for a local directory
codexm web [status|stop|logs]                 Optional compatibility web (separate bundle)
codexm web user --username NAME              Configure the independent web login
codexm web --public-origin https://HOST      Use an authenticated HTTPS reverse proxy
codexm doctor                               Check native CLI and local paths
codexm doctor --pin-shared-storage          Configure one local SQLite home for Codex
codexm runtime status                       Show the selected official Codex CLI
codexm runtime pin PACKAGE_DIRECTORY        Verify and pin a private official Codex release
codexm shell-init zsh                        Shell integration

Unlocked chats resume directly; archived chats are unarchived first.
An owning shared daemon can archive/release the selected chat before resume.
A verified macOS GUI can restart after confirmation EACH time (all GUI work stops).
Existing interactive tmux CLIs reconnect without stopping or resuming their work.
New terminals are windows in the default server’s single codexm session.
Legacy servers remain reachable through connection windows without restarts.
Then codex --no-daemon --no-alt-screen resume THREAD owns all subsequent work.
No manager model, unattended account rotation, scheduling or history sync.
Existing manager data is read-only metadata; old worker services are not started.
`

func Main(args []string) error {
	f := flag.NewFlagSet("codexm", flag.ContinueOnError)
	path := f.String("config", "", "configuration file")
	version := f.Bool("version", false, "version")
	f.Usage = func() { fmt.Print(compactHelp) }
	if e := f.Parse(args); e != nil {
		if errors.Is(e, flag.ErrHelp) {
			return nil
		}
		return e
	}
	if *version {
		fmt.Println("codexm " + config.Version)
		return nil
	}
	args = f.Args()
	command := ""
	if len(args) > 0 {
		command, args = args[0], args[1:]
	}
	if command == "history-sync" {
		return errors.New("history-sync has been removed; codexm does not synchronize conversations across machines")
	}
	if command == "shell-init" {
		if len(args) != 1 || args[0] != "zsh" {
			return errors.New("usage: codexm shell-init zsh")
		}
		fmt.Print(shellinit.Zsh)
		return nil
	}
	if command == "__install-web" {
		if len(args) != 2 {
			return errors.New("expected source and destination")
		}
		m, e := webbundle.Copy(args[0], args[1])
		if e == nil {
			fmt.Println(m.Digest)
		}
		return e
	}
	if command == "__migrate-config" {
		return nil
	} // preserve old policy for still-running legacy workers
	if command == "__prompt-command" {
		// Retired plugin hooks must never block or submit ordinary native prompts.
		fmt.Println("{}")
		return nil
	}
	if command == "help" {
		fmt.Print(compactHelp)
		return nil
	}
	allowed := map[string]bool{"": true, "list": true, "status": true, "resume": true, "open": true, "account": true, "accounts": true, "migrate-toolbar": true, "terminal": true, "app": true, "web": true, "__web": true, "__web-gui-relay": true, "__native-run": true, "__gui-reopen": true, "__handoff": true, "handoff": true, "handoff-status": true, "usage": true, "bridge": true, "doctor": true, "runtime": true}
	if !allowed[command] {
		return fmt.Errorf("%q is excluded from compact codexm; use list, resume, account or web (existing work is preserved)", command)
	}
	c, e := nativecli.Load(*path)
	if e != nil {
		return e
	}
	ctx := context.Background()
	self, e := os.Executable()
	if e != nil {
		return e
	}
	self, _ = filepath.EvalSymlinks(self)
	switch command {
	case "runtime":
		return compactRuntime(ctx, c, args)
	case "__handoff":
		if len(args) != 1 {
			return errors.New("missing handoff request")
		}
		return nativecli.RunHandoff(ctx, c, self, args[0])
	case "handoff-status":
		if len(args) != 1 {
			return errors.New("usage: codexm handoff-status THREAD")
		}
		s, e := nativecli.HandoffStatus(c, args[0])
		if e != nil {
			return e
		}
		return json.NewEncoder(os.Stdout).Encode(s)
	case "handoff":
		if len(args) < 1 {
			return errors.New("usage: codexm handoff THREAD --account NAME [--if-low 5]")
		}
		id := args[0]
		f := flag.NewFlagSet("handoff", flag.ContinueOnError)
		account := f.String("account", "", "next saved account or default")
		threshold := f.Int("if-low", -1, "request only when 5h or week remaining is at most this percent")
		if e = f.Parse(args[1:]); e != nil {
			return e
		}
		if f.NArg() != 0 || *account == "" || *threshold < -1 || *threshold > 100 {
			return errors.New("specify --account NAME and a threshold from 0 to 100")
		}
		s, e := nativecli.RequestHandoff(ctx, c, self, id, *account, *threshold)
		if e != nil {
			if *threshold < 0 && term.IsTerminal(int(os.Stdin.Fd())) && term.IsTerminal(int(os.Stdout.Fd())) {
				if handled, guiErr := nativecli.TryGUIHandoff(ctx, c, id, *account); handled {
					return guiErr
				}
			}
			return e
		}
		fmt.Printf("Handoff accepted, not yet completed: %s → %s\nThread: %s\nCheck: codexm handoff-status %s\nAfter replacement: codexm terminal %s\n", s.Source.Account, s.Target.Account, id, id, nativecli.TargetTerminal(c, s))
		return nil
	case "usage":
		f := flag.NewFlagSet("usage", flag.ContinueOnError)
		account := f.String("account", "default", "saved nickname or default")
		all := f.Bool("all", false, "all registered accounts and default")
		model := f.String("model", "", "model-specific limit bucket")
		if e = f.Parse(args); e != nil {
			return e
		}
		if f.NArg() != 0 {
			return errors.New("unexpected usage argument")
		}
		names := []string{*account}
		if *all {
			names = []string{"default"}
			saved, e := nativecli.Accounts(c)
			if e != nil {
				return e
			}
			for _, a := range saved {
				names = append(names, a.Name)
			}
		}
		results := make([]nativecli.Usage, 0, len(names))
		for _, name := range names {
			results = append(results, nativecli.ReadUsage(ctx, c, name, *model))
		}
		return json.NewEncoder(os.Stdout).Encode(results)
	case "account":
		return accountCommand(ctx, c, args)
	case "accounts":
		if len(args) == 1 && args[0] == "--json" {
			a, e := nativecli.AccountCatalog(c)
			if e != nil {
				return e
			}
			return json.NewEncoder(os.Stdout).Encode(a)
		}
		return accountCommand(ctx, c, []string{"--list"})
	case "migrate-toolbar":
		f := flag.NewFlagSet("migrate-toolbar", flag.ContinueOnError)
		source := f.String("source", "", "legacy Codex Usage support directory")
		apply := f.Bool("apply", false, "copy missing logins and preserve native settings")
		if e = f.Parse(args); e != nil {
			return e
		}
		if f.NArg() != 0 {
			return errors.New("unexpected migration argument")
		}
		r, e := nativecli.ImportToolbar(c, *source, *apply)
		if e != nil {
			return e
		}
		return json.NewEncoder(os.Stdout).Encode(r)
	case "app":
		f := flag.NewFlagSet("app", flag.ContinueOnError)
		f.Usage = func() { fmt.Fprintln(f.Output(), "Usage: codexm app [DIRECTORY] (default: current directory)") }
		if err := f.Parse(args); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return nil
			}
			return err
		}
		if f.NArg() > 1 {
			return errors.New("usage: codexm app [DIRECTORY]")
		}
		dir := "."
		if f.NArg() == 1 {
			dir = f.Arg(0)
		}
		id, err := nativecli.CreateAppChat(ctx, c, dir)
		if err != nil {
			return err
		}
		fmt.Println("Created web chat:", id)
		if address := webhost.ChatURL(c, id); address != "" {
			fmt.Println(address)
		}
		return nil
	case "web":
		webctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
		defer stop()
		return webhost.Command(webctx, c, self, args, os.Stdout)
	case "__web-gui-relay":
		return nativecli.RunWebGUIRelay(ctx, c, args, os.Stdout)
	case "__web":
		if len(args) != 1 {
			return errors.New("missing web launch spec")
		}
		webctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
		defer stop()
		return webhost.Run(webctx, c, args[0])
	case "__gui-reopen":
		if len(args) != 1 {
			return errors.New("missing GUI recovery spec")
		}
		helperctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
		defer stop()
		return nativecli.RunGUIReopen(helperctx, c, args[0])
	case "__native-run":
		if len(args) != 1 {
			return errors.New("missing native launch spec")
		}
		return nativecli.RunSession(ctx, c, args[0])
	case "bridge":
		if (len(args) != 1 && len(args) != 2) || args[0] != "--stdio" || (len(args) == 2 && args[1] != "--web") {
			return errors.New("usage: codexm bridge --stdio [--web]")
		}
		bridgectx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
		defer stop()
		if len(args) == 2 {
			return nativecli.ServeWeb(bridgectx, c, self, os.Stdin, os.Stdout)
		}
		return nativecli.Serve(bridgectx, c, self, os.Stdin, os.Stdout)
	case "doctor", "status":
		f := flag.NewFlagSet(command, flag.ContinueOnError)
		jsonOutput := f.Bool("json", false, "JSON summary")
		var pinStorage bool
		if command == "doctor" {
			f.BoolVar(&pinStorage, "pin-shared-storage", false, "set native sqlite_home to the shared Codex home")
		}
		if err := f.Parse(args); err != nil {
			return err
		}
		if f.NArg() != 0 {
			return errors.New("unexpected status argument")
		}
		if pinStorage {
			backup, err := accounts.PinNativeStorage(c)
			if err != nil {
				return err
			}
			home := config.Expand(c.Runtime.SharedCodexHome)
			if *jsonOutput {
				return json.NewEncoder(os.Stdout).Encode(map[string]string{"sqlite_home": home, "configuration_backup": backup})
			}
			fmt.Printf("Shared Codex SQLite home: %s\n", home)
			if backup != "" {
				fmt.Printf("Configuration backup: %s\n", backup)
			}
			return nil
		}
		r, e := nativecli.Resolver(c)
		if e != nil {
			return e
		}
		list, e := nativecli.List(ctx, c)
		if e != nil {
			return e
		}
		archived := 0
		for _, entry := range list.Sessions {
			if entry.Archived {
				archived++
			}
		}
		storage := "CODEX_HOME fallback"
		if pinned, err := accounts.NativeStoragePinned(c); err != nil {
			storage = err.Error()
		} else if pinned {
			storage = "shared path configured"
		}
		if *jsonOutput {
			return json.NewEncoder(os.Stdout).Encode(map[string]any{"mode": "native-cli", "codex": r.Binary, "chats": len(list.Sessions), "archived": archived, "history": config.Expand(c.Runtime.SharedCodexHome), "sqlite_storage": storage, "manager": false, "scheduler": false, "history_sync": false, "tmux_server": nativecli.CodexTmuxServer, "tmux_session": nativecli.WorkspaceSession, "gui_restart": "confirm-each-time"})
		}
		fmt.Printf("Mode: official CLI handoff\nCodex: %s\nLocal chats: %d (%d archived)\nHistory: %s\nSQLite storage: %s\nTmux: %s / session %s; GUI restart: confirm each time\nManager/scheduler/history-sync: excluded\n", r.Binary, len(list.Sessions), archived, config.Expand(c.Runtime.SharedCodexHome), storage, nativecli.CodexTmuxServer, nativecli.WorkspaceSession)
		return nil
	case "terminal":
		if len(args) != 1 {
			return errors.New("usage: codexm terminal SESSION")
		}
		return nativecli.Attach(ctx, c, args[0])
	case "list":
		f := flag.NewFlagSet("list", flag.ContinueOnError)
		j := f.Bool("json", false, "JSON")
		archived := f.Bool("archived", false, "include archived chats")
		search := f.String("search", "", "filter titles, projects, accounts and IDs")
		f.Bool("all", true, "all project directories")
		if e := f.Parse(args); e != nil {
			return e
		}
		if f.NArg() != 0 {
			return errors.New("unexpected list argument")
		}
		list, e := nativecli.List(ctx, c)
		if e != nil {
			return e
		}
		list.Sessions = filterChats(list.Sessions, *search, *archived)
		if *j {
			return json.NewEncoder(os.Stdout).Encode(list)
		}
		fmt.Printf("Codex conversations: %d\n", len(list.Sessions))
		printChats(list.Sessions, 0, len(list.Sessions))
		return nil
	case "resume", "open":
		if len(args) == 0 {
			return errors.New("usage: codexm resume THREAD --account NAME")
		}
		id := args[0]
		f := flag.NewFlagSet("resume", flag.ContinueOnError)
		name := f.String("account", "", "saved nickname or default")
		background := f.Bool("terminal", command == "open", "named tmux terminal")
		continuation := f.Bool("continue", false, "submit one continuation after resume")
		if e := f.Parse(args[1:]); e != nil {
			return e
		}
		if f.NArg() != 0 {
			return errors.New("unexpected resume argument")
		}
		if *name == "" {
			if !term.IsTerminal(int(os.Stdin.Fd())) {
				return errors.New("--account NAME is required without an interactive terminal")
			}
			list, listErr := nativecli.List(ctx, c)
			if listErr != nil {
				return listErr
			}
			previous := ""
			for _, chat := range list.Sessions {
				if chat.ID == id {
					previous = chat.Account
					break
				}
			}
			*name, e = chooseAccount(c, bufio.NewScanner(os.Stdin), previous)
			if e != nil {
				return e
			}
		}
		if *background {
			l, e := nativecli.OpenContinuation(ctx, c, self, id, *name, *continuation, "")
			if e == nil {
				fmt.Printf("Native terminal: %s\n%s\n", l.Session, nativecli.AttachCommand(l))
			}
			return e
		}
		l, e := nativecli.Plan(ctx, c, id, *name)
		if e != nil {
			return e
		}
		l.Continue = *continuation
		return nativecli.Resume(ctx, c, l)
	default:
		if len(args) != 0 {
			return errors.New("unexpected argument")
		}
		if !term.IsTerminal(int(os.Stdin.Fd())) {
			return errors.New("interactive terminal required; use codexm list --json")
		}
		return openNativeTUI(c, self)
	}
}
func filterChats(all []catalog.Entry, search string, archive bool) []catalog.Entry {
	out := []catalog.Entry{}
	search = strings.ToLower(search)
	for _, e := range all {
		if e.Archived && !archive {
			continue
		}
		if search != "" && !strings.Contains(strings.ToLower(e.Title+" "+e.ID+" "+e.Cwd+" "+e.Account), search) {
			continue
		}
		out = append(out, e)
	}
	return out
}
func printChats(all []catalog.Entry, start, end int) {
	for i := start; i < end && i < len(all); i++ {
		e := all[i]
		account := e.Account
		if account == "" {
			account = "unknown"
		}
		arch := ""
		if e.Archived {
			arch = " [archived]"
		}
		fmt.Printf("%3d. %s%s\n     %s · last account: %s · %s\n", i+1, compactLine(e.Title), arch, compactLine(e.ID), compactLine(account), compactLine(e.Cwd))
	}
}
func compactLine(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 32 || r == 127 {
			return ' '
		}
		return r
	}, s)
}
func chooseAccount(c config.Config, s *bufio.Scanner, previous string) (string, error) {
	a, e := nativecli.Accounts(c)
	if e != nil {
		return "", e
	}
	fmt.Println("\nResume with account: 0. native default")
	selected, selectedName := 0, "default"
	for i, x := range a {
		fmt.Printf("%d. %s\n", i+1, x.Name)
		if x.Name == previous {
			selected, selectedName = i+1, x.Name
		}
	}
	for {
		fmt.Printf("Account number [Enter: %d · %s, q: cancel]: ", selected, selectedName)
		if !s.Scan() {
			return "", errors.New("cancelled")
		}
		v := strings.TrimSpace(s.Text())
		if v == "" {
			return selectedName, nil
		}
		if v == "q" {
			return "", errors.New("cancelled")
		}
		n, e := strconv.Atoi(v)
		if e == nil && n >= 0 && n <= len(a) {
			if n == 0 {
				return "default", nil
			}
			return a[n-1].Name, nil
		}
		fmt.Println("Choose an account number.")
	}
}
func openNativeTUI(c config.Config, self string) error {
	if !term.IsTerminal(int(os.Stdout.Fd())) {
		return errors.New("interactive terminal required; use codexm list --json")
	}
	ui := filepath.Join(filepath.Dir(self), "codexm-tui")
	info, err := os.Lstat(ui)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
		return errors.New("Rust terminal component is missing; reinstall from source with ./install.sh --build")
	}
	conf, err := filepath.Abs(c.Path)
	if err != nil {
		return err
	}
	return syscall.Exec(ui, []string{ui, "--bridge", self, "--config", conf}, os.Environ())
}
