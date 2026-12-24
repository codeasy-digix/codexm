// Package webhost owns only a local web process and its bridge, never workers.
package webhost

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/codeasy-digix/codexm/internal/accounts"
	"github.com/codeasy-digix/codexm/internal/catalog"
	"github.com/codeasy-digix/codexm/internal/config"
	"github.com/codeasy-digix/codexm/internal/service"
	"github.com/codeasy-digix/codexm/internal/webbundle"
	"golang.org/x/sys/unix"
)

type Spec struct {
	Session, Origin, Directory, Program, Config, Binary, State string
	Listen                                                     string
	TmuxServer                                                 string `json:"tmux_server,omitempty"`
	Workspace                                                  bool   `json:"workspace,omitempty"`
	Service                                                    bool   `json:"service,omitempty"`
	External                                                   bool   `json:"external_supervisor,omitempty"`
	WebOnly                                                    bool   `json:"web_only,omitempty"`
	Args                                                       []string
	PID                                                        int
}

func webTmuxServer(spec Spec) string {
	if spec.TmuxServer == "" {
		return "default"
	}
	return spec.TmuxServer
}
func webTmux(ctx context.Context, spec Spec, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "tmux", append([]string{"-L", webTmuxServer(spec)}, args...)...)
}

func webTarget(spec Spec) string {
	if spec.Workspace {
		return "codexm:" + spec.Session
	}
	return spec.Session + ":"
}
func webAlive(ctx context.Context, spec Spec) bool {
	if spec.External {
		if spec.PID <= 0 || syscall.Kill(spec.PID, 0) != nil {
			return false
		}
		lock, err := os.OpenFile(filepath.Join(spec.State, "process.lock"), os.O_RDWR, 0)
		if err != nil {
			return false
		}
		defer lock.Close()
		return unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB) == unix.EWOULDBLOCK
	}
	if spec.Service {
		return webService(spec).Status(ctx).Running
	}
	if spec.Session == "" {
		return false
	}
	if !spec.Workspace {
		return webTmux(ctx, spec, "has-session", "-t", "="+spec.Session).Run() == nil
	}
	b, err := webTmux(ctx, spec, "list-panes", "-t", webTarget(spec), "-F", "#{window_name}").Output()
	return err == nil && strings.TrimSpace(string(b)) == spec.Session
}

func webService(spec Spec) service.Manager {
	c := config.Defaults()
	c.Path = spec.Config
	c.Storage.StateDir = filepath.Dir(spec.State)
	return service.Manager{Config: c, Self: spec.Binary, Kind: "web"}
}

func Command(ctx context.Context, c config.Config, self string, args []string, out io.Writer) error {
	action := "start"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		action, args = args[0], args[1:]
	}
	f := flag.NewFlagSet("web", flag.ContinueOnError)
	dev := f.String("dev", "", "Meteor web directory for development")
	bundle := f.String("bundle", "", "built Meteor bundle directory")
	port := f.Int("port", 4317, "loopback port")
	noOpen := f.Bool("no-open", false, "print the local URL without opening a browser")
	publicOrigin := f.String("public-origin", "", "HTTPS origin served by a loopback reverse proxy")
	webOnly := f.Bool("web-only", false, "handle only conversations owned by the web app")
	username := f.String("username", "", "web login username (web user)")
	passwordStdin := f.Bool("password-stdin", false, "read web password from stdin (web user)")
	member := f.Bool("member", false, "create or update a separate web member (web user)")
	assigned := f.String("thread", "", "restrict this member to one existing chat and its project directory")
	tools := f.String("external-tools", "", "on or off for an existing member and pinned Codex account (web user)")
	workspaceTools := f.String("workspace-tools", "", "on or off for workspace code tools in an existing assigned runtime (web user)")
	account := f.String("codex-account", "", "use this named Codex login for the assigned chat (web user)")
	if err := f.Parse(args); err != nil {
		return err
	}
	if f.NArg() != 0 {
		return errors.New("unexpected web argument")
	}
	if *bundle == "" {
		*bundle = filepath.Join(filepath.Dir(self), "web", "bundle")
	}
	state := filepath.Join(c.StateDir(), "web")
	if *tools != "" && *workspaceTools != "" {
		return errors.New("choose --external-tools or --workspace-tools")
	}
	toolMode := *tools
	if *workspaceTools != "" {
		toolMode = *workspaceTools
	}
	if toolMode != "" && (action != "user" || !*member || *account == "" || *assigned != "" || *passwordStdin ||
		(toolMode != "on" && toolMode != "off")) {
		return errors.New("set tools with web user --member --username NAME --codex-account ACCOUNT and an on or off value")
	}
	if action == "user" {
		if *account != "" {
			if !*member {
				return errors.New("--codex-account requires --member with an assigned chat")
			}
			// Revocation remains possible after a login expires or is removed.
			if toolMode != "off" {
				if err := accounts.ValidateNativeAccount(c, *account); err != nil {
					return err
				}
				if slices.Contains(c.AccountRegistry.Removed, *account) || accounts.InspectIdentity(c, *account).Key == "" {
					return errors.New("a registered Codex login with a verifiable identity is required")
				}
			}
			if *workspaceTools != "" {
				if err := setAssignedWorkspaceTools(state, *username, *account, toolMode == "on"); err != nil {
					return err
				}
				fmt.Fprintln(out, "Assigned workspace tools:", toolMode)
				return nil
			}
			if *tools != "" {
				if err := setAssignedTools(state, *username, *account, *tools == "on"); err != nil {
					return err
				}
				fmt.Fprintln(out, "Assigned external tools:", *tools)
				return nil
			}
			if *assigned == "" {
				if *passwordStdin {
					return errors.New("binding an existing assignment does not read a web password")
				}
				if err := bindAssignedLogin(state, *username, *account); err != nil {
					return err
				}
				fmt.Fprintln(out, "Assigned Codex login updated. The web password is unchanged.")
				return nil
			}
		}
		var workspace string
		if *assigned != "" {
			if !*member {
				return errors.New("--thread requires --member")
			}
			entry, err := catalog.Lookup(ctx, config.Expand(c.Runtime.SharedCodexHome), *assigned)
			if err != nil || entry.ID != *assigned || !filepath.IsAbs(entry.Cwd) {
				return errors.New("an existing local thread with a project directory is required")
			}
			workspace, err = filepath.EvalSymlinks(entry.Cwd)
			if err != nil {
				return err
			}
			home, err := os.UserHomeDir()
			info, statErr := os.Stat(workspace)
			// Never turn a home directory, its ancestors or Codex credentials into a writable project.
			rel, _ := filepath.Rel(workspace, home)
			inHome, _ := filepath.Rel(home, workspace)
			if err != nil || statErr != nil || !info.IsDir() || filepath.IsLocal(rel) ||
				(filepath.IsLocal(inHome) && strings.HasPrefix(inHome, ".")) {
				return errors.New("choose a chat with a dedicated project directory")
			}
		}
		return configureLogin(state, *username, *passwordStdin, *member, *assigned, workspace, *account, out)
	}
	if *username != "" || *passwordStdin || *member || *assigned != "" || *account != "" {
		return errors.New("login options require codexm web user")
	}
	if *webOnly && action != "start" && action != "serve" {
		return errors.New("--web-only requires web start or web serve")
	}
	path := filepath.Join(state, "launch.json")
	var spec Spec
	b, _ := os.ReadFile(path)
	_ = json.Unmarshal(b, &spec)
	if spec.TmuxServer != "" && spec.TmuxServer != "codex" && spec.TmuxServer != "default" {
		return errors.New("unrecognized web tmux server; launch receipt preserved")
	}
	alive := webAlive(ctx, spec)
	switch action {
	case "verify":
		m, err := webbundle.Verify(config.Expand(*bundle), true)
		if err != nil {
			return err
		}
		return json.NewEncoder(out).Encode(m)
	case "status":
		return json.NewEncoder(out).Encode(map[string]any{"running": alive && ready(state, spec.Origin), "starting": alive && !ready(state, spec.Origin), "url": spec.Origin, "session": spec.Session, "state": state, "tmux_server": webTmuxServer(spec), "os_service": spec.Service || spec.External, "external_supervisor": spec.External, "web_only": spec.WebOnly})
	case "logs":
		b, err := os.ReadFile(filepath.Join(state, "web.log"))
		if err != nil {
			return err
		}
		if len(b) > 16000 {
			b = b[len(b)-16000:]
		}
		_, err = out.Write(b)
		return err
	case "stop":
		if spec.External {
			return errors.New("web is managed by an external OS service; stop it with its service manager")
		}
		if spec.Service {
			if err := webService(spec).Stop(ctx); err != nil {
				return err
			}
			fmt.Fprintln(out, "Web service stopped. Its web tasks stop; unrelated native GUI/CLI work is preserved.")
			return nil
		}
		if !alive {
			fmt.Fprintln(out, "Local web is stopped.")
			return nil
		}
		if err := webTmux(ctx, spec, "send-keys", "-t", webTarget(spec), "C-c").Run(); err != nil {
			return err
		}
		for range 100 {
			if !webAlive(ctx, spec) {
				fmt.Fprintln(out, "Local web and bridge stopped. Native CLI terminals keep running.")
				return nil
			}
			time.Sleep(100 * time.Millisecond)
		}
		return errors.New("web shutdown did not finish; inspect its named tmux session")
	case "uninstall":
		if spec.External {
			return errors.New("web is managed by an external OS service; remove its registration with its service manager")
		}
		if !spec.Service {
			return errors.New("no managed web service is registered for this configuration")
		}
		if err := webService(spec).Uninstall(ctx); err != nil {
			return err
		}
		fmt.Fprintln(out, "Web service registration removed; local web data preserved.")
		return nil
	case "start":
		if spec.External && !alive {
			return errors.New("web is managed by an external OS service; start it with its service manager")
		}
	case "serve":
		if *dev != "" {
			return errors.New("web serve requires a production bundle")
		}
	default:
		return errors.New("usage: codexm web [start|serve|status|stop|logs|user|uninstall] [--public-origin https://HOST] [--web-only] [--no-open]")
	}
	if alive {
		if action == "serve" {
			return errors.New("another web process owns this configuration")
		}
		if !ready(state, spec.Origin) {
			fmt.Fprintln(out, "Web is starting; inspect codexm web logs and retry when ready.")
			return nil
		}
		return open(ctx, state, spec.Origin, *noOpen, out)
	}
	if *port < 1024 || *port > 65532 {
		return errors.New("web port must be 1024–65532")
	}
	if err := os.MkdirAll(state, 0700); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(state, "launcher.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err = unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return errors.New("web launch already in progress")
	}
	address := "127.0.0.1:" + strconv.Itoa(*port)
	probe, err := net.Listen("tcp", address)
	if err != nil {
		return errors.New("local web port is already in use")
	}
	probe.Close()
	spec = Spec{Session: "codexm-web", TmuxServer: "default", Workspace: true, Origin: "http://" + address, Config: c.Path, Binary: self, State: state}
	spec.Listen = address
	spec.WebOnly = *webOnly
	if *publicOrigin != "" {
		spec.Origin, err = httpsOrigin(*publicOrigin)
		if err != nil {
			return err
		}
		if _, err = os.Stat(filepath.Join(state, "login.json")); err != nil {
			return errors.New("configure codexm web user before enabling a public origin")
		}
	}
	if *dev != "" {
		spec.Session = "codexm-web-dev"
		spec.Directory = config.Expand(*dev)
		spec.Program, err = exec.LookPath("meteor")
		spec.Args = []string{"run", "--port", address, "--app-port", "127.0.0.1:" + strconv.Itoa(*port+2)}
	} else {
		spec.Directory = config.Expand(*bundle)
		spec.Args = []string{"main.js"}
		spec.Service = true
		spec.Session = ""
		spec.Workspace = false
	}
	if err != nil {
		return err
	}
	if !filepath.IsAbs(spec.Directory) {
		return errors.New("web directory must be absolute")
	}
	required := "main.js"
	if *dev != "" {
		required = filepath.Join(".meteor", "release")
	}
	if _, err = os.Stat(filepath.Join(spec.Directory, required)); err != nil {
		return fmt.Errorf("web bundle is missing; build/install it or use --dev /absolute/path/to/web: %w", err)
	}
	if *dev == "" {
		if _, err = webbundle.Verify(spec.Directory, false); err != nil {
			return err
		}
		spec.Program, err = nodeProgram(ctx, c)
		if err != nil {
			return err
		}
	}
	if action == "serve" {
		spec.External, spec.Service, spec.PID = true, false, os.Getpid()
		return runWeb(ctx, spec, func() error {
			b, _ := json.Marshal(spec)
			if err := config.AtomicWrite(path, b, 0600); err != nil {
				return err
			}
			return unix.Flock(int(lock.Fd()), unix.LOCK_UN)
		})
	}
	if webAlive(ctx, spec) {
		return errors.New("named web session belongs to another configuration")
	}
	b, _ = json.Marshal(spec)
	if err = config.AtomicWrite(path, b, 0600); err != nil {
		return err
	}
	_ = os.Remove(filepath.Join(state, "ready.json"))
	if spec.Service {
		if err = webService(spec).Install(ctx, true); err != nil {
			return err
		}
		fmt.Fprintf(out, "OS user service: %s\n", webService(spec).Label())
	} else {
		if webTmux(ctx, spec, "has-session", "-t", "=codexm").Run() != nil {
			if err = webTmux(ctx, spec, "new-session", "-d", "-s", "codexm", "-n", "home").Run(); err != nil {
				return err
			}
		}
		windowArgs := []string{"new-window", "-d", "-t", "codexm:", "-n", spec.Session}
		for _, key := range []string{"PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"} {
			if value, ok := os.LookupEnv(key); ok {
				windowArgs = append(windowArgs, "-e", key+"="+value)
			}
		}
		windowArgs = append(windowArgs, self, "--config", c.Path, "__web", path)
		if err = webTmux(ctx, spec, windowArgs...).Run(); err != nil {
			return err
		}
		fmt.Fprintf(out, "tmux -L %s attach -t %s\n", webTmuxServer(spec), webTarget(spec))
	}
	for range 600 {
		if ready(state, spec.Origin) {
			return open(ctx, state, spec.Origin, *noOpen, out)
		}
		if !webAlive(ctx, spec) {
			return errors.New("web exited during startup; inspect codexm web logs")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
	fmt.Fprintf(out, "Building; check codexm web status and logs. URL: %s\n", spec.Origin)
	return nil
}

func nodeProgram(ctx context.Context, c config.Config) (string, error) {
	name := "node"
	if c.Runtime.WebNodeBinary != "" {
		name = config.Expand(c.Runtime.WebNodeBinary)
		if !filepath.IsAbs(name) {
			return "", errors.New("web Node binary must be an absolute path")
		}
	}
	program, err := exec.LookPath(name)
	if err != nil {
		return "", err
	}
	version, err := exec.CommandContext(ctx, program, "--version").Output()
	if err != nil || !strings.HasPrefix(string(version), "v24.") {
		return "", errors.New("local web requires Node 24; set runtime.web_node_binary to its absolute path")
	}
	return program, nil
}

func ready(state, origin string) bool {
	var status struct {
		PID    int    `json:"pid"`
		Origin string `json:"origin"`
	}
	b, err := os.ReadFile(filepath.Join(state, "ready.json"))
	if err != nil || json.Unmarshal(b, &status) != nil || status.PID <= 0 || status.Origin != origin || syscall.Kill(status.PID, 0) != nil {
		return false
	}
	var spec Spec
	b, err = os.ReadFile(filepath.Join(state, "launch.json"))
	if err != nil || json.Unmarshal(b, &spec) != nil {
		return false
	}
	address, err := listenAddress(spec)
	if err != nil {
		return false
	}
	conn, err := net.DialTimeout("tcp", address, 100*time.Millisecond)
	if err != nil {
		return false
	}
	conn.Close()
	return true
}
func open(ctx context.Context, state, origin string, noOpen bool, out io.Writer) error {
	if _, err := os.Stat(filepath.Join(state, "login.json")); err == nil {
		fmt.Fprintln(out, origin)
		if noOpen {
			return nil
		}
		return openBrowser(ctx, origin)
	}
	// Each local invocation grants one new browser session. Existing cookies
	// remain valid; a consumed code must not strand a second browser.
	code := make([]byte, 32)
	if _, err := rand.Read(code); err != nil {
		return err
	}
	token := hex.EncodeToString(code)
	if err := config.AtomicWrite(filepath.Join(state, "access"), []byte(token+"\n"), 0600); err != nil {
		return err
	}
	fmt.Fprintln(out, origin)
	if noOpen {
		fmt.Fprintf(out, "Local access code file: %s\n", filepath.Join(state, "access"))
		return nil
	}
	return openBrowser(ctx, origin+"#"+token)
}
func openBrowser(ctx context.Context, target string) error {
	opener := "open"
	if _, err := exec.LookPath(opener); err != nil {
		opener = "xdg-open"
	}
	return exec.CommandContext(ctx, opener, target).Run()
}

func ChatURL(c config.Config, thread string) string {
	state := filepath.Join(c.StateDir(), "web")
	data, err := os.ReadFile(filepath.Join(state, "launch.json"))
	var spec Spec
	if err != nil || json.Unmarshal(data, &spec) != nil || spec.State != state {
		return ""
	}
	if _, err := listenAddress(spec); err != nil {
		return ""
	}
	return strings.TrimSuffix(spec.Origin, "/") + "/chat/" + thread
}

func Run(ctx context.Context, c config.Config, path string) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var s Spec
	if err = json.Unmarshal(b, &s); err != nil {
		return err
	}
	if s.Config != c.Path || s.State != filepath.Join(c.StateDir(), "web") {
		return errors.New("web launch configuration mismatch")
	}
	return runWeb(ctx, s, nil)
}

func runWeb(ctx context.Context, s Spec, publish func() error) error {
	address, err := listenAddress(s)
	if err != nil {
		return err
	}
	_, port, _ := net.SplitHostPort(address)
	lock, err := os.OpenFile(filepath.Join(s.State, "process.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err = unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return errors.New("another web process owns this configuration")
	}
	if publish != nil {
		if err := publish(); err != nil {
			return err
		}
	}
	_ = os.Remove(filepath.Join(s.State, "ready.json"))
	log, err := os.OpenFile(filepath.Join(s.State, "web.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer log.Close()
	cmd := exec.Command(s.Program, s.Args...)
	cmd.Dir = s.Directory
	if !s.External {
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	}
	cmd.Env = append(os.Environ(), "BIND_IP=127.0.0.1", "ROOT_URL="+s.Origin, "PORT="+port, "CODEXM_BINARY="+s.Binary, "CODEXM_CONFIG="+s.Config, "CODEXM_WEB_STATE="+s.State, "CODEXM_WEB_ONLY="+strconv.FormatBool(s.WebOnly), "DO_NOT_TRACK=1", "RSPACK_DEVSERVER_PORT="+strconv.Itoa(func() int { p, _ := strconv.Atoi(port); return p + 3 }()))
	if len(s.Args) > 0 && s.Args[0] == "main.js" {
		cmd.Env = append(cmd.Env, "CODEXM_WEB_TERMINAL_PTY="+filepath.Join(s.Directory, "native", "web-terminal-pty"))
		if os.Getenv("MONGO_URL") == "" {
			dir, err := filepath.EvalSymlinks(filepath.Join(s.State, "history-cache"))
			socket := filepath.Join(dir, "mongodb.sock")
			if err != nil || !privateMongoPath(dir, os.ModeDir) || !privateMongoPath(socket, os.ModeSocket) {
				return errors.New("Meteor accounts require the private history-cache MongoDB socket or MONGO_URL")
			}
			cmd.Env = append(cmd.Env, "MONGO_URL=mongodb://"+url.PathEscape(socket)+"/codexm_web_accounts?directConnection=true")
		}
	}
	cmd.Stdout = log
	cmd.Stderr = log
	if err = cmd.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	signal := func(sig syscall.Signal) {
		if s.External {
			_ = cmd.Process.Signal(sig)
		} else {
			_ = syscall.Kill(-cmd.Process.Pid, sig)
		}
	}
	select {
	case err = <-done:
	case <-ctx.Done():
		signal(syscall.SIGTERM)
		select {
		case err = <-done:
		case <-time.After(5 * time.Second):
			signal(syscall.SIGKILL)
			err = <-done
		}
	}
	_ = os.Remove(filepath.Join(s.State, "ready.json"))
	return err
}

func privateMongoPath(path string, kind os.FileMode) bool {
	info, err := os.Lstat(path)
	if err != nil || info.Mode().Type() != kind || info.Mode().Perm()&0077 != 0 {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && stat.Uid == uint32(os.Getuid())
}

func httpsOrigin(value string) (string, error) {
	u, err := url.Parse(value)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("public origin must be an HTTPS origin without credentials, paths or query strings")
	}
	if p := u.Port(); p != "" {
		n, e := strconv.Atoi(p)
		if e != nil || n < 1 || n > 65535 {
			return "", errors.New("invalid HTTPS port")
		}
	}
	return "https://" + strings.ToLower(strings.TrimSuffix(u.Host, ":443")), nil
}
func listenAddress(s Spec) (string, error) {
	address := s.Listen
	if address == "" {
		address = strings.TrimPrefix(s.Origin, "http://")
	}
	host, port, err := net.SplitHostPort(address)
	n, numberErr := strconv.Atoi(port)
	if err != nil || host != "127.0.0.1" || numberErr != nil || n < 1024 || n > 65532 {
		return "", errors.New("Meteor listener must remain on 127.0.0.1:1024–65532")
	}
	if s.Origin != "http://"+address {
		if _, err := httpsOrigin(s.Origin); err != nil {
			return "", err
		}
	}
	return address, nil
}
