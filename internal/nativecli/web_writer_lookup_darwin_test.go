//go:build darwin && cgo

package nativecli

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestDarwinWebLookupDistinguishesChildrenFromOtherOpeners(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	file, err := os.Create(filepath.Join(t.TempDir(), "test.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	child := exec.CommandContext(ctx, "/bin/cat")
	child.ExtraFiles = []*os.File{file}
	in, err := child.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = in.Close()
		_ = child.Wait()
	}()
	scoped, ok := nativeWebFilePIDs(ctx, file.Name(), true)
	if !ok || len(scoped) != 1 || scoped[0] != child.Process.Pid {
		t.Fatalf("child lookup: %v", scoped)
	}
	all, ok := nativeWebFilePIDs(ctx, file.Name(), false)
	if !ok || !slices.Contains(all, os.Getpid()) || !slices.Contains(all, child.Process.Pid) {
		t.Fatalf("complete lookup lost an opener: %v", all)
	}
	cancel()
	if _, ok := nativeWebFilePIDs(ctx, file.Name(), true); ok {
		t.Fatal("canceled lookup reported authority")
	}
}
