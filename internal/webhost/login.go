package webhost

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"

	"github.com/codeasy-digix/codexm/internal/config"
	"golang.org/x/term"
)

type loginRecord struct {
	Username       string `json:"username"`
	Algorithm      string `json:"algorithm"`
	Iterations     int    `json:"iterations"`
	Salt           string `json:"salt"`
	Hash           string `json:"hash"`
	Thread         string `json:"thread,omitempty"`
	Workspace      string `json:"workspace,omitempty"`
	Account        string `json:"codex_account,omitempty"`
	ExternalTools  bool   `json:"external_tools,omitempty"`
	WorkspaceTools bool   `json:"workspace_tools,omitempty"`
}

var webUsername = regexp.MustCompile(`^[A-Za-z0-9_.@-]{1,64}$`)

func saveLogin(state, username, password string) error {
	return saveWebLogin(state, username, password, false)
}

func memberLoginPath(state, username string) string {
	identity := sha256.Sum256([]byte(strings.ToLower(username)))
	return filepath.Join(state, "members", hex.EncodeToString(identity[:])+".json")
}

func saveWebLogin(state, username, password string, member bool) error {
	return saveScopedLogin(state, username, password, member, "", "", "")
}

func lockWebLogin(state string) (*os.File, error) {
	if err := os.MkdirAll(state, 0700); err != nil {
		return nil, err
	}
	fd, err := syscall.Open(filepath.Join(state, "login.lock"), syscall.O_CREAT|syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0600)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), "web login lock")
	if err := syscall.Flock(fd, syscall.LOCK_EX); err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

func saveScopedLogin(state, username, password string, member bool, thread, workspace, account string) error {
	if !webUsername.MatchString(username) {
		return errors.New("username must contain 1–64 letters, numbers, or _.@-")
	}
	if len(password) < 8 || len(password) > 1024 || strings.ContainsAny(password, "\r\n\x00") {
		return errors.New("password must contain 8–1024 bytes without newlines")
	}
	lock, err := lockWebLogin(state)
	if err != nil {
		return err
	}
	defer lock.Close()
	path := filepath.Join(state, "login.json")
	memberPath := memberLoginPath(state, username)
	if member {
		var admin loginRecord
		raw, err := os.ReadFile(path)
		if err != nil || json.Unmarshal(raw, &admin) != nil || admin.Username == "" {
			return errors.New("configure the primary web login before creating a member")
		}
		if strings.EqualFold(username, admin.Username) {
			return errors.New("the primary web username is reserved")
		}
		path = memberPath
	}
	// Older servers understand ordinary members only. A rollback must never
	// give an assigned login the broader privileges of an ordinary member.
	assignedPath := filepath.Join(state, "assigned-members", filepath.Base(memberPath))
	_, assignedErr := os.Lstat(assignedPath)
	if assignedErr != nil && !os.IsNotExist(assignedErr) {
		return assignedErr
	}
	if !member || thread != "" || assignedErr == nil {
		if _, err := os.Lstat(memberPath); !os.IsNotExist(err) {
			return errors.New("username is already reserved for an ordinary member")
		}
	}
	if member && (thread != "" || assignedErr == nil) {
		path = assignedPath
	} else if !member && assignedErr == nil {
		return errors.New("username is already reserved for an assigned member")
	}
	salt := make([]byte, 32)
	if _, err := rand.Read(salt); err != nil {
		return err
	}
	hash, err := pbkdf2.Key(sha256.New, password, salt, 600000, 32)
	if err != nil {
		return err
	}
	externalTools, workspaceTools := false, false
	// A password reset must not turn an assigned account into an ordinary member.
	if member && assignedErr == nil {
		previous, err := readAssignedLogin(path, username)
		if err != nil {
			return err
		}
		if thread == "" {
			thread, workspace = previous.Thread, previous.Workspace
		}
		if account == "" {
			account = previous.Account
		}
		externalTools = previous.ExternalTools && account != "" && account == previous.Account &&
			thread == previous.Thread && workspace == previous.Workspace
		workspaceTools = externalTools && previous.WorkspaceTools
	}
	return writeLogin(path, loginRecord{Username: username, Algorithm: "pbkdf2-sha256", Iterations: 600000,
		Salt: hex.EncodeToString(salt), Hash: hex.EncodeToString(hash), Thread: thread, Workspace: workspace, Account: account,
		ExternalTools: externalTools, WorkspaceTools: workspaceTools})
}

func readAssignedLogin(path, username string) (loginRecord, error) {
	var row loginRecord
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 4096 {
		return row, errors.New("an existing private assigned member is required")
	}
	raw, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(raw, &row) != nil || !strings.EqualFold(row.Username, username) ||
		row.Thread == "" || !filepath.IsAbs(row.Workspace) || row.Algorithm != "pbkdf2-sha256" ||
		row.Iterations != 600000 || len(row.Salt) != 64 || len(row.Hash) != 64 {
		return row, errors.New("invalid assigned login record")
	}
	return row, nil
}

func writeLogin(path string, row loginRecord) error {
	b, err := json.Marshal(row)
	if err != nil {
		return err
	}
	return config.AtomicWrite(path, b, 0600)
}

func bindAssignedLogin(state, username, account string) error {
	if !webUsername.MatchString(username) {
		return errors.New("username must contain 1–64 letters, numbers, or _.@-")
	}
	lock, err := lockWebLogin(state)
	if err != nil {
		return err
	}
	defer lock.Close()
	path := filepath.Join(state, "assigned-members", filepath.Base(memberLoginPath(state, username)))
	row, err := readAssignedLogin(path, username)
	if err != nil || row.Account == account {
		return err
	}
	row.Account = account
	row.ExternalTools = false // An opt-in never follows a change of execution account.
	row.WorkspaceTools = false
	return writeLogin(path, row)
}

// setAssignedTools changes only a verified, existing assignment. Requiring
// the pinned account prevents accidentally enabling a different login.
func setAssignedTools(state, username, account string, enabled bool) error {
	return setAssignedToolGrant(state, username, account, false, enabled)
}

func setAssignedWorkspaceTools(state, username, account string, enabled bool) error {
	return setAssignedToolGrant(state, username, account, true, enabled)
}

func setAssignedToolGrant(state, username, account string, workspace, enabled bool) error {
	if !webUsername.MatchString(username) || !config.Nickname.MatchString(account) || account == "default" {
		return errors.New("a member username and a named Codex account are required")
	}
	lock, err := lockWebLogin(state)
	if err != nil {
		return err
	}
	defer lock.Close()
	path := filepath.Join(state, "assigned-members", filepath.Base(memberLoginPath(state, username)))
	row, err := readAssignedLogin(path, username)
	if err != nil {
		return err
	}
	if row.Account != account {
		return errors.New("the named account does not match this existing assignment")
	}
	before := row
	if workspace {
		if enabled && !row.ExternalTools {
			return errors.New("enable external tools for the isolated project runtime first")
		}
		row.WorkspaceTools = enabled
	} else {
		row.ExternalTools = enabled
		row.WorkspaceTools = enabled && row.WorkspaceTools
	}
	if row == before {
		return nil
	}
	return writeLogin(path, row)
}

func configureLogin(state, username string, stdin, member bool, thread, workspace, account string, out io.Writer) error {
	var password []byte
	var err error
	if stdin {
		password, err = io.ReadAll(io.LimitReader(os.Stdin, 4097))
		password = []byte(strings.TrimSuffix(strings.TrimSuffix(string(password), "\n"), "\r"))
	} else {
		if !term.IsTerminal(int(os.Stdin.Fd())) {
			return errors.New("use --password-stdin when no terminal is attached")
		}
		fmt.Fprint(out, "Web password: ")
		password, err = term.ReadPassword(int(os.Stdin.Fd()))
		fmt.Fprintln(out)
		if err == nil {
			fmt.Fprint(out, "Repeat password: ")
			var confirm []byte
			confirm, err = term.ReadPassword(int(os.Stdin.Fd()))
			fmt.Fprintln(out)
			if err == nil && string(password) != string(confirm) {
				return errors.New("passwords do not match")
			}
		}
	}
	if err != nil {
		return err
	}
	if err = saveScopedLogin(state, username, string(password), member, thread, workspace, account); err != nil {
		return err
	}
	fmt.Fprintln(out, "Web login saved. Earlier browser sessions for this login are revoked.")
	return nil
}
