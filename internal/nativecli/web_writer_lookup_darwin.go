//go:build darwin && cgo

package nativecli

/*
#include <libproc.h>
#include <stdlib.h>
*/
import "C"

import (
	"context"
	"os"
	"time"
	"unsafe"
)

// A libproc call cannot be canceled once it enters the kernel. Bound both
// caller latency and outstanding lookups, even with a stuck filesystem.
var webFileLookupSlots = make(chan struct{}, 2)

func nativeWebFilePIDs(ctx context.Context, file string, childrenOnly bool) ([]int, bool) {
	if ctx.Err() != nil {
		return nil, false
	}
	budget := 2 * time.Second
	if childrenOnly {
		budget = 250 * time.Millisecond
	}
	select {
	case webFileLookupSlots <- struct{}{}:
	default:
		return nil, false
	}
	result := make(chan []int, 1)
	go func() {
		defer func() { <-webFileLookupSlots }()
		scope, parent := C.uint32_t(C.PROC_ALL_PIDS), C.uint32_t(0)
		if childrenOnly {
			scope, parent = C.PROC_PPID_ONLY, C.uint32_t(os.Getpid())
		}
		path := C.CString(file)
		defer C.free(unsafe.Pointer(path))
		// More than one match cannot authorize delivery. A full buffer
		// is ambiguous, so defer to the complete portable check.
		var buf [32]C.int
		size := int(unsafe.Sizeof(buf))
		n := int(C.proc_listpidspath(scope, parent, path, 0, unsafe.Pointer(&buf[0]), C.int(size)))
		width := int(unsafe.Sizeof(buf[0]))
		if n <= 0 || n >= size || n%width != 0 {
			result <- nil
			return
		}
		pids := make([]int, 0, n/width)
		for _, pid := range buf[:n/width] {
			if pid <= 1 {
				result <- nil
				return
			}
			pids = append(pids, int(pid))
		}
		result <- pids
	}()
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case pids := <-result:
		return pids, len(pids) != 0 && ctx.Err() == nil
	case <-ctx.Done():
	case <-timer.C:
	}
	return nil, false
}
