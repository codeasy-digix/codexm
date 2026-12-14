//go:build !darwin || !cgo

package nativecli

import "context"

func nativeWebFilePIDs(context.Context, string, bool) ([]int, bool) {
	return nil, false
}
