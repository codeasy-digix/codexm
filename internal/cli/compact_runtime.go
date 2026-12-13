package cli

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"

	"github.com/codeasy-digix/codexm/internal/config"
	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

func compactRuntime(ctx context.Context, c config.Config, args []string) error {
	if len(args) == 0 || len(args) == 1 && args[0] == "status" {
		r, err := cr.LocateNative(c)
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		version, err := exec.CommandContext(ctx, r.Binary, "--version").Output()
		if err != nil {
			return err
		}
		fmt.Printf("%s\n%s\n", strings.TrimSpace(string(version)), r.Binary)
		return nil
	}
	if len(args) != 2 || args[0] != "pin" {
		return errors.New("usage: codexm runtime status | codexm runtime pin PACKAGE_DIRECTORY")
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	r, err := cr.PinNativePackage(ctx, c, config.Expand(args[1]))
	if err != nil {
		return err
	}
	fmt.Printf("%s\n%s\n", r.Version, r.Binary)
	return nil
}
