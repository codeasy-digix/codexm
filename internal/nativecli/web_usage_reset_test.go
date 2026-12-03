package nativecli

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/codeasy-digix/codexm/internal/accounts"
)

func TestWebResetCreditRevalidatesAndSendsOneOfficialRequest(t *testing.T) {
	const id = "chosen-credit"
	const operation = "10000000-0000-4000-8000-000000000001"
	for _, tc := range []struct {
		name, status, outcome          string
		expired, changed, disconnected bool
		want                           string
		calls                          int
	}{
		{name: "confirmed", status: "available", outcome: "reset", want: "reset", calls: 1},
		{name: "nothing restored", status: "available", outcome: "nothingToReset", want: "nothingToReset", calls: 1},
		{name: "expired", status: "available", expired: true, want: "noCredit"},
		{name: "already spent", status: "redeemed", want: "noCredit"},
		{name: "different login", status: "available", changed: true},
		{name: "unknown result", status: "available", disconnected: true, calls: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			expiry := time.Now().Add(time.Hour).Unix()
			if tc.expired {
				expiry = time.Now().Add(-time.Hour).Unix()
			}
			summary, err := json.Marshal(map[string]any{"rateLimitResetCredits": map[string]any{
				"availableCount": 2,
				"credits": []webResetCredit{
					{ID: "another-credit", Status: "available", ResetType: "codexRateLimits"},
					{ID: id, Status: tc.status, ResetType: "codexRateLimits", ExpiresAt: &expiry},
				},
			}})
			if err != nil {
				t.Fatal(err)
			}
			calls := 0
			call := func(_ context.Context, method string, params, reply any) error {
				switch method {
				case "account/rateLimits/read":
					return json.Unmarshal(summary, reply)
				case "account/rateLimitResetCredit/consume":
					calls++
					if !reflect.DeepEqual(params, map[string]string{"creditId": id, "idempotencyKey": operation}) {
						t.Fatalf("wrong coupon or operation: %v", params)
					}
					if tc.disconnected {
						return context.DeadlineExceeded
					}
					reply.(*webResetResult).Outcome = tc.outcome
					return nil
				}
				t.Fatalf("unexpected request %s", method)
				return nil
			}
			result, err := redeemWebResetCredit(t.Context(), call, id, operation, func() error {
				if tc.changed {
					return errors.New("login changed")
				}
				return nil
			})
			if (err != nil) != (tc.changed || tc.disconnected) || calls != tc.calls || result.Outcome != tc.want {
				t.Fatalf("outcome %q, calls %d, error %v", result.Outcome, calls, err)
			}
		})
	}
}

func TestWebResetCreditWithOfficialRuntime(t *testing.T) {
	const first, second = "coupon-first", "coupon-second"
	const creditID = "fixture-selected-credit"
	const operation = "10000000-0000-4000-8000-000000000971"
	now := time.Now()
	resetAt := now.Add(time.Hour).Unix()
	var consumed atomic.Int32
	f := newGUIControlFixtureDuration(t, "stdio", 45*time.Second, func(f *guiControlFixture) {
		backend := func(w http.ResponseWriter, r *http.Request) bool {
			user := fixtureLoginName(r.Header.Get("Authorization"))
			switch {
			case strings.HasSuffix(r.URL.Path, "/api/codex/usage"):
				used := 95
				if consumed.Load() != 0 {
					used = 0
				}
				window := func(minutes int) map[string]any {
					return map[string]any{"used_percent": used, "limit_window_seconds": 60 * minutes,
						"reset_at": resetAt, "reset_after_seconds": 3600}
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"account_id": "fixture-workspace", "user_id": user, "plan_type": "team",
					"rate_limit": map[string]any{"allowed": true, "limit_reached": false,
						"primary_window": window(300), "secondary_window": window(10080)},
					"rate_limit_reset_credits": map[string]any{"available_count": 1 - consumed.Load()}})
			case strings.HasSuffix(r.URL.Path, "/api/codex/rate-limit-reset-credits"):
				credits := []map[string]any{}
				if consumed.Load() == 0 {
					credits = append(credits, map[string]any{"id": creditID, "reset_type": "codex_rate_limits", "status": "available",
						"granted_at": now.UTC().Format(time.RFC3339), "expires_at": now.Add(time.Hour).UTC().Format(time.RFC3339)})
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"available_count": len(credits), "credits": credits})
			case strings.HasSuffix(r.URL.Path, "/api/codex/rate-limit-reset-credits/consume"):
				var args map[string]string
				if err := json.NewDecoder(r.Body).Decode(&args); err != nil || args["credit_id"] != creditID ||
					args["redeem_request_id"] != operation || user != first || r.Method != http.MethodPost {
					t.Error("the official runtime sent the wrong login, credit or operation")
					w.WriteHeader(http.StatusBadRequest)
					return true
				}
				consumed.Add(1)
				_, _ = w.Write([]byte(`{"code":"reset","windows_reset":2}`))
			default:
				return false
			}
			return true
		}
		setupWebFixtureLoginsWithBackend(t, f, backend, first, second)
		if _, err := accounts.SetNativeDefault(f.c, first); err != nil {
			t.Fatal(err)
		}
	})
	w := NewWebChat(f.ctx, f.c)
	defer w.Close()

	read := func() webLimits {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
			limits, err := w.usage("default", false)
			if err != nil {
				t.Fatal(err)
			}
			if !limits.Loading {
				return limits
			}
		}
		t.Fatal("account usage did not finish")
		return webLimits{}
	}
	limits := read()
	if limits.FiveHour == nil || *limits.FiveHour != 5 || limits.FiveHourResetsAt == nil || *limits.FiveHourResetsAt != resetAt ||
		limits.WeekResetsAt == nil || *limits.WeekResetsAt != resetAt || limits.Revision == "" ||
		limits.ResetCredits == nil || len(limits.ResetCredits.Credits) != 1 || limits.ResetCredits.Credits[0].ID != creditID {
		t.Fatalf("the official runtime did not report the usage schedule and coupon: %+v", limits)
	}
	params, _ := json.Marshal(map[string]string{"account": "default", "usage_revision": limits.Revision, "credit_id": creditID})
	req := Request{Version: 1, Owner: "coupon-fixture-browser", Operation: operation, Method: "web.usageReset", Params: params}
	if _, err := accounts.SetNativeDefault(f.c, second); err != nil {
		t.Fatal(err)
	}
	stale := req
	stale.Operation = "10000000-0000-4000-8000-000000000972"
	if _, err := w.Dispatch(f.ctx, stale); err == nil || consumed.Load() != 0 {
		t.Fatal("a stale default login redeemed a coupon", err)
	}
	if _, err := accounts.SetNativeDefault(f.c, first); err != nil {
		t.Fatal(err)
	}
	if result, err := w.Dispatch(f.ctx, req); err != nil || result != (webResetResult{Outcome: "reset"}) {
		t.Fatal("the official runtime did not redeem the selected fixture coupon", result, err)
	}
	if _, err := w.Dispatch(f.ctx, req); err != nil || consumed.Load() != 1 {
		t.Fatal("the completed receipt was not returned without resubmitting", err)
	}
	after := read()
	if after.FiveHour == nil || *after.FiveHour != 100 || after.ResetCredits == nil || *after.ResetCredits.AvailableCount != 0 {
		t.Fatalf("redemption did not invalidate the displayed quota and coupon cache: %+v", after)
	}
}
