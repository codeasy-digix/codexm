package nativecli

import (
	"context"
	"time"

	"github.com/codeasy-digix/codexm/internal/config"
)

// A single fresh observation covers the entire catalog, including GUI and
// terminal writers. Keep uncertain owners out of a one-time settings change.
// This query never loads a chat or creates a new account connection.
func (w *WebChat) accountExclusions(ctx context.Context) (map[string]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	w.writers.mu.Lock()
	previous := w.writers.writers
	w.writers.mu.Unlock()
	writers, err := observeWebWriters(ctx, config.Expand(w.c.Runtime.SharedCodexHome), previous, "", webWriter{})
	if err != nil {
		return nil, err
	}
	excluded := make(map[string]string)
	for id, writer := range writers {
		if writer.activity.State != "idle" {
			excluded[id] = writer.activity.State
		}
	}
	// A turn can already be active before its first event is on disk.
	live, release := w.leaseExistingConnections()
	defer release()
	for _, c := range live {
		loaded, err := webLoadedThreads(ctx, c.client)
		if err != nil {
			return nil, err
		}
		for id := range loaded {
			if writer, found := writers[id]; found && writer.pid != c.process.PID {
				excluded[id] = "unknown"
				continue
			}
			thread, err := c.client.Read(ctx, id, false)
			switch {
			case err != nil || thread.ID != id:
				excluded[id] = "unknown"
			case thread.Status.Type == "idle":
				delete(excluded, id)
			case thread.Status.Type == "active":
				excluded[id] = "running"
			default:
				excluded[id] = "unknown"
			}
		}
	}
	w.mu.Lock()
	for id, active := range w.guiTransfers {
		if active {
			excluded[id] = "unknown"
		}
	}
	w.mu.Unlock()
	return excluded, ctx.Err()
}
