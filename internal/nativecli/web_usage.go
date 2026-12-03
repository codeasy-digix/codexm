package nativecli

import (
	"context"
	"sync"
	"time"

	"github.com/codeasy-digix/codexm/internal/accounts"
)

type webLimits struct {
	FiveHour         *int             `json:"fiveHour"`
	Week             *int             `json:"week"`
	FiveHourResetsAt *int64           `json:"fiveHourResetsAt,omitempty"`
	WeekResetsAt     *int64           `json:"weekResetsAt,omitempty"`
	ResetCredits     *webResetCredits `json:"resetCredits,omitempty"`
	Revision         string           `json:"revision,omitempty"`
	Loading          bool             `json:"loading"`
}

type webUsageEntry struct {
	limits    webLimits
	checkedAt time.Time
}

type webUsageCache struct {
	mu      sync.Mutex
	entries map[string]webUsageEntry
	pending int
}

// The bridge serves one request at a time. Keep the passive official quota
// probe outside that request loop and share it across tabs for the same login.
func (w *WebChat) usage(account string, force bool) (webLimits, error) {
	if account == "" {
		account = "default"
	}
	c := w.c
	if account != "default" {
		if err := requireRegisteredAccount(c, account); err != nil {
			return webLimits{}, err
		}
	}
	identity := accounts.InspectIdentity(c, account)
	revision := identity.Revision
	cache := &w.usageCache
	cache.mu.Lock()
	defer cache.mu.Unlock()
	freshFor := time.Minute
	if force {
		freshFor = 5 * time.Second
	}
	if entry, ok := cache.entries[revision]; ok && (entry.limits.Loading || time.Since(entry.checkedAt) < freshFor) {
		return entry.limits, nil
	}
	if cache.pending >= 2 {
		return webLimits{Loading: true}, nil
	}
	if cache.entries == nil {
		cache.entries = make(map[string]webUsageEntry)
	}
	for key, entry := range cache.entries {
		if !entry.limits.Loading && time.Since(entry.checkedAt) >= time.Minute {
			delete(cache.entries, key)
		}
	}
	loading := webLimits{Loading: true}
	started := time.Now()
	cache.entries[revision] = webUsageEntry{limits: loading, checkedAt: started}
	cache.pending++
	go func() {
		ctx, cancel := context.WithTimeout(w.ctx, 10*time.Second)
		defer cancel()
		read, err := ReadDesktopUsage(ctx, c, account)
		var limits webLimits
		if err == nil && read.Revision == revision {
			usage := usageFromSnapshot(read.Snapshot, "")
			limits.FiveHour, limits.Week = usage.FiveHour, usage.Week
			limits.FiveHourResetsAt, limits.WeekResetsAt = usage.fiveHourResetsAt, usage.weekResetsAt
			limits.ResetCredits = readWebResetCredits(read.Snapshot.ResetCredits)
			if identity.Key != "" {
				limits.Revision = revision
			}
		}
		cache.mu.Lock()
		// A read started before coupon use cannot restore invalidated quota.
		if entry := cache.entries[revision]; entry.limits.Loading && entry.checkedAt == started {
			cache.entries[revision] = webUsageEntry{limits: limits, checkedAt: time.Now()}
		}
		cache.pending--
		cache.mu.Unlock()
	}()
	return loading, nil
}

func (w *WebChat) invalidateUsage(revision string) {
	w.usageCache.mu.Lock()
	delete(w.usageCache.entries, revision)
	w.usageCache.mu.Unlock()
}
