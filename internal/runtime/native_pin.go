package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/codeasy-digix/codexm/internal/config"
)

const packageEntrypoint = "bin/codex"

var nativeRelease = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)

type nativePackage struct {
	LayoutVersion int    `json:"layoutVersion"`
	Version       string `json:"version"`
	Entrypoint    string `json:"entrypoint"`
}

func readNativePackage(dir string) (nativePackage, error) {
	var pkg nativePackage
	data, err := os.ReadFile(filepath.Join(dir, "codex-package.json"))
	if err != nil {
		return pkg, err
	}
	if err := json.Unmarshal(data, &pkg); err != nil {
		return pkg, err
	}
	if pkg.LayoutVersion != 1 || pkg.Entrypoint != packageEntrypoint || !nativeRelease.MatchString(pkg.Version) {
		return pkg, errors.New("expected an official Codex release package with bin/codex")
	}
	binary, err := os.Lstat(filepath.Join(dir, pkg.Entrypoint))
	if err != nil {
		return pkg, err
	}
	if !binary.Mode().IsRegular() || binary.Mode().Perm()&0111 == 0 {
		return pkg, errors.New("the package entry point is not an executable file")
	}
	return pkg, nil
}

// LocateInstalled keeps the explicit configuration and PATH behavior used
// before a private release was selected. It also identifies external writers.
func LocateInstalled(c config.Config) (Resolver, error) {
	if c.Runtime.CodexBinary == "" {
		if path, err := exec.LookPath("codex"); err == nil {
			c.Runtime.CodexBinary = path
		}
	}
	return Locate(c)
}

func LocateNative(c config.Config) (Resolver, error) {
	if c.Runtime.CodexBinary != "" {
		return LocateInstalled(c)
	}
	root := config.NativeRuntimeDir()
	current := filepath.Join(root, "current")
	if _, err := os.Lstat(current); errors.Is(err, fs.ErrNotExist) {
		return LocateInstalled(c)
	} else if err != nil {
		return Resolver{}, err
	}
	path, err := filepath.EvalSymlinks(current)
	if err != nil {
		return Resolver{}, fmt.Errorf("cannot resolve the pinned Codex package: %w", err)
	}
	versions, err := filepath.EvalSymlinks(filepath.Join(root, "versions"))
	if err != nil || filepath.Dir(path) != versions {
		return Resolver{}, errors.New("pinned Codex package must be inside its version directory")
	}
	pkg, err := readNativePackage(path)
	if err != nil {
		return Resolver{}, fmt.Errorf("invalid pinned Codex package: %w", err)
	}
	return Resolver{Config: c, Binary: filepath.Join(path, pkg.Entrypoint), Version: "codex-cli " + pkg.Version, Managed: true}, nil
}

// PinNativePackage checks an isolated copy of the whole official package.
// Once selected, immutable version paths remain available to existing jobs.
func PinNativePackage(ctx context.Context, c config.Config, source string) (Resolver, error) {
	if c.Runtime.CodexBinary != "" {
		return Resolver{}, errors.New("runtime.codex_binary already selects an explicit Codex installation")
	}
	source, err := filepath.Abs(source)
	if err != nil {
		return Resolver{}, err
	}
	source, err = filepath.EvalSymlinks(source)
	if err != nil {
		return Resolver{}, err
	}
	if _, err := readNativePackage(source); err != nil {
		return Resolver{}, fmt.Errorf("invalid Codex release package: %w", err)
	}
	root := config.NativeRuntimeDir()
	if err := os.MkdirAll(root, 0700); err != nil {
		return Resolver{}, err
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return Resolver{}, err
	}
	if relative, err := filepath.Rel(source, root); err == nil && filepath.IsLocal(relative) {
		return Resolver{}, errors.New("the package directory must not contain the runtime installation directory")
	}
	versions := filepath.Join(root, "versions")
	if err := os.MkdirAll(versions, 0700); err != nil {
		return Resolver{}, err
	}
	stage, err := os.MkdirTemp(root, ".prepare-")
	if err != nil {
		return Resolver{}, err
	}
	defer os.RemoveAll(stage)
	candidate := filepath.Join(stage, "package")
	if err := os.CopyFS(candidate, os.DirFS(source)); err != nil {
		return Resolver{}, err
	}
	if err := fs.WalkDir(os.DirFS(candidate), ".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !entry.IsDir() && !entry.Type().IsRegular() {
			return fmt.Errorf("the Codex package must contain only directories and regular files: %s", path)
		}
		return nil
	}); err != nil {
		return Resolver{}, err
	}
	pkg, err := readNativePackage(candidate)
	if err != nil {
		return Resolver{}, err
	}
	binary := filepath.Join(candidate, pkg.Entrypoint)
	want := "codex-cli " + pkg.Version
	answer, err := exec.CommandContext(ctx, binary, "--version").Output()
	if err != nil {
		return Resolver{}, fmt.Errorf("cannot run the copied Codex CLI: %w", err)
	}
	if strings.TrimSpace(string(answer)) != want {
		return Resolver{}, errors.New("Codex CLI version does not match its package manifest")
	}
	if err := CheckProtocol(ctx, binary); err != nil {
		return Resolver{}, err
	}
	if err := ctx.Err(); err != nil {
		return Resolver{}, err
	}

	current := filepath.Join(root, "current")
	if info, err := os.Lstat(current); err == nil && info.Mode()&os.ModeSymlink == 0 {
		return Resolver{}, errors.New("pinned runtime entry is not a symbolic link")
	} else if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return Resolver{}, err
	}
	dest := filepath.Join(versions, "codex-"+pkg.Version+"-"+strings.TrimPrefix(filepath.Base(stage), ".prepare-"))
	link := filepath.Join(stage, "current")
	if err := os.Symlink(dest, link); err != nil {
		return Resolver{}, err
	}
	if err := os.Rename(candidate, dest); err != nil {
		return Resolver{}, err
	}
	if err := os.Rename(link, current); err != nil {
		return Resolver{}, err
	}
	return Resolver{Config: c, Binary: filepath.Join(dest, pkg.Entrypoint), Version: want, Managed: true}, nil
}
