package runtime

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/codeasy-digix/codexm/internal/config"
)

func TestNativePinIsIndependentOfInstalledCLI(t *testing.T) {
	root := t.TempDir()
	t.Setenv("XDG_DATA_HOME", filepath.Join(root, "data"))
	t.Setenv("PATH", root)
	c := config.Defaults()
	ctx := context.Background()
	ordinary, err := filepath.EvalSymlinks(fakeEngine(t, root, "0.172.0", true))
	if err != nil {
		t.Fatal(err)
	}
	original, err := LocateNative(c)
	if err != nil || original.Binary != ordinary || original.Managed {
		t.Fatal(original, err)
	}
	release := func(name, version string, valid bool) string {
		t.Helper()
		dir := filepath.Join(root, name)
		fakeEngine(t, filepath.Join(dir, "bin"), version, valid)
		if err := os.WriteFile(filepath.Join(dir, "codex-package.json"),
			[]byte(`{"layoutVersion":1,"version":"`+version+`","entrypoint":"bin/codex"}`), 0600); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	first, err := PinNativePackage(ctx, c, release("candidate", "0.177.4", true))
	if err != nil || !first.Managed {
		t.Fatal(first, err)
	}
	fakeEngine(t, root, "0.178.0", true)
	if _, err := PinNativePackage(ctx, c, release("incompatible", "0.179.0", false)); err == nil {
		t.Fatal("incompatible package replaced the selected release")
	}
	installed, err := LocateInstalled(c)
	if err != nil || installed.Binary != ordinary {
		t.Fatal(installed, err)
	}
	selected, err := LocateNative(c)
	if err != nil || selected.Binary != first.Binary || selected.Version != "codex-cli 0.177.4" {
		t.Fatal(selected, err)
	}
	next, err := PinNativePackage(ctx, c, release("replacement", "0.180.0", true))
	if err != nil || next.Binary == first.Binary {
		t.Fatal(next, err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(first.Binary), "codex-code-mode-host")); err != nil {
		t.Fatal("the previous release and its helper must survive a pin", err)
	}
	c.Runtime.CodexBinary = ordinary
	explicit, err := LocateNative(c)
	if err != nil || explicit.Binary != ordinary || explicit.Managed {
		t.Fatal(explicit, err)
	}
}
