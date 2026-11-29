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
	Username   string `json:"username"`
	Algorithm  string `json:"algorithm"`
	Iterations int    `json:"iterations"`
	Salt       string `json:"salt"`
	Hash       string `json:"hash"`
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
	if !webUsername.MatchString(username) {
		return errors.New("username must contain 1–64 letters, numbers, or _.@-")
	}
	if len(password) < 8 || len(password) > 1024 || strings.ContainsAny(password, "\r\n\x00") {
		return errors.New("password must contain 8–1024 bytes without newlines")
	}
	if err := os.MkdirAll(state, 0700); err != nil {
		return err
	}
	fd, err := syscall.Open(filepath.Join(state, "login.lock"), syscall.O_CREAT|syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0600)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	if err := syscall.Flock(fd, syscall.LOCK_EX); err != nil {
		return err
	}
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
	} else if _, err := os.Lstat(memberPath); !os.IsNotExist(err) {
		return errors.New("this username is already reserved for a member")
	}
	salt := make([]byte, 32)
	if _, err := rand.Read(salt); err != nil {
		return err
	}
	hash, err := pbkdf2.Key(sha256.New, password, salt, 600000, 32)
	if err != nil {
		return err
	}
	b, err := json.Marshal(loginRecord{username, "pbkdf2-sha256", 600000, hex.EncodeToString(salt), hex.EncodeToString(hash)})
	if err != nil {
		return err
	}
	return config.AtomicWrite(path, b, 0600)
}

func configureLogin(state, username string, stdin, member bool, out io.Writer) error {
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
	if err = saveWebLogin(state, username, string(password), member); err != nil {
		return err
	}
	fmt.Fprintln(out, "Web login saved. Earlier browser sessions for this login are revoked.")
	return nil
}
