package nativecli

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/codeasy-digix/codexm/internal/accounts"
	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

const consumeWebResetCredit = "account/rateLimitResetCredit/consume"

type webResetCredit struct {
	ID          string `json:"id"`
	ResetType   string `json:"resetType"`
	Status      string `json:"status"`
	ExpiresAt   *int64 `json:"expiresAt,omitempty"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
}

type webResetCredits struct {
	AvailableCount *int64           `json:"availableCount"`
	Credits        []webResetCredit `json:"credits"`
}

func readWebResetCredits(raw json.RawMessage) *webResetCredits {
	var credits webResetCredits
	if len(raw) == 0 || json.Unmarshal(raw, &credits) != nil || credits.AvailableCount == nil || *credits.AvailableCount < 0 {
		return nil
	}
	return &credits
}

func validWebResetCreditID(id string) bool {
	return id != "" && len(id) <= 256 && strings.IndexFunc(id, unicode.IsControl) == -1
}

type webResetResult struct {
	Outcome string `json:"outcome"`
}

func (w *WebChat) resetUsage(ctx context.Context, r Request, p webParams) (any, error) {
	if p.Principal != "" && p.Principal != webPrimaryUser {
		return nil, errors.New("이 로그인에서는 리셋 쿠폰을 사용할 수 없습니다.")
	}
	if !validWebResetCreditID(p.ResetCredit) {
		return nil, errors.New("사용할 리셋 쿠폰을 선택해 주세요.")
	}
	account := p.Account
	if account == "" {
		account = "default"
	}
	probeAccount := account
	if account == "default" {
		// Keep a linked default on its current named home while the request runs.
		probeAccount = accounts.LinkedNativeDefault(w.c)
	} else if err := requireRegisteredAccount(w.c, account); err != nil {
		return nil, err
	}
	identity := accounts.InspectIdentity(w.c, account)
	changed := errors.New("계정이 바뀌었습니다. 사용량을 다시 확인해 주세요.")
	if identity.Key == "" || identity.Revision != p.UsageRevision {
		return nil, changed
	}
	resolver, err := Resolver(w.c)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	client, err := resolver.Probe(ctx, probeAccount)
	if err != nil {
		return nil, errors.New("선택한 계정의 Codex 연결을 열지 못했습니다.")
	}
	defer client.Close()
	if verifyLiveWebLogin(ctx, client, identity) != nil {
		return nil, errors.New("선택한 계정의 ChatGPT 로그인과 워크스페이스를 확인하지 못했습니다.")
	}
	defer w.invalidateUsage(identity.Revision)
	return redeemWebResetCredit(ctx, client.Call, p.ResetCredit, r.Operation, func() error {
		if accounts.InspectIdentity(w.c, account).Revision != identity.Revision {
			return changed
		}
		return nil
	})
}

func redeemWebResetCredit(ctx context.Context, call func(context.Context, string, any, any) error,
	id, operation string, verify func() error) (webResetResult, error) {
	var snapshot accounts.Snapshot
	if err := call(ctx, "account/rateLimits/read", struct{}{}, &snapshot); err != nil {
		return webResetResult{}, errors.New("현재 리셋 쿠폰 목록을 확인하지 못했습니다.")
	}
	credits := readWebResetCredits(snapshot.ResetCredits)
	now := time.Now().Unix()
	if credits == nil || *credits.AvailableCount == 0 || !slices.ContainsFunc(credits.Credits, func(credit webResetCredit) bool {
		return credit.ID == id && credit.ResetType == "codexRateLimits" && strings.EqualFold(credit.Status, "available") &&
			(credit.ExpiresAt == nil || *credit.ExpiresAt > now)
	}) {
		return webResetResult{Outcome: "noCredit"}, nil
	}
	if err := verify(); err != nil {
		return webResetResult{}, err
	}

	// The receipt and upstream key identify one explicit user action. A
	// missing response is never an instruction to submit it again.
	var reply webResetResult
	err := call(ctx, consumeWebResetCredit, map[string]string{"idempotencyKey": operation, "creditId": id}, &reply)
	var rpc *cr.RPCError
	if errors.As(err, &rpc) && rpc.Code == -32601 {
		return webResetResult{}, errors.New("설치된 Codex에서 쿠폰 사용을 지원하지 않습니다.")
	}
	if err == nil {
		switch reply.Outcome {
		case "reset", "nothingToReset", "noCredit", "alreadyRedeemed":
			return reply, nil
		}
	}
	return webResetResult{}, errors.New("쿠폰 사용 결과를 확인하지 못했습니다. 잔여 한도와 쿠폰 목록을 확인해 주세요.")
}
