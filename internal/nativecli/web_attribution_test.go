package nativecli

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

func TestWebMemberAttributionBindsReceiptToThreadAndWebLogin(t *testing.T) {
	c := fixture(t)
	const name = "Guest"
	principal := fmt.Sprintf("%x", sha256.Sum256([]byte("guest")))
	dir := filepath.Join(c.StateDir(), "web", "members")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, principal+".json"), []byte(`{"username":"Guest"}`), 0600); err != nil {
		t.Fatal(err)
	}
	w := &WebChat{c: c, webOnly: true}
	p := webParams{Thread: fixtureID, Principal: principal}
	request := Request{Method: "web.send", Owner: "browser-fixture", Operation: "member-operation-one"}
	request.Params, _ = json.Marshal(p)
	if err := w.attributeMemberInput(&request, p, nil); err != nil {
		t.Fatal(err)
	}
	if request.nativeMessageID() == request.Operation {
		t.Fatal("member input must carry a distinct, server-issued native ID")
	}
	if _, err := os.Stat(filepath.Join(c.StateDir(), "web", "member-participants", p.Thread, principal)); err != nil {
		t.Fatal(err)
	}
	calls := 0
	for range 2 {
		if _, err := mutate(c, request, func() (any, error) {
			calls++
			author := memberMessageAuthor(c.StateDir(), p.Thread, request.nativeMessageID())
			if author == nil || author.Name != name || author.ID != principal {
				t.Fatalf("receipt must exist before submitting input: %#v", author)
			}
			return true, nil
		}, true); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 1 {
		t.Fatalf("input submitted %d times", calls)
	}
	if got := memberMessageAuthor(c.StateDir(), "22222222-3333-4444-8888-000000000000", request.nativeMessageID()); got != nil {
		t.Fatal("attribution must remain in the original chat")
	}
	admin := Request{Method: "web.send", Owner: "admin-browser", Operation: "admin-operation-one"}
	p.Principal, p.Account = webPrimaryUser, "guest"
	if err := w.attributeMemberInput(&admin, p, nil); err != nil || admin.nativeMessageID() != admin.Operation {
		t.Fatal("the execution account does not identify the web author", err)
	}
	admin.Operation = request.nativeMessageID()
	if err := w.attributeMemberInput(&admin, p, nil); err == nil {
		t.Fatal("the browser must not be able to supply an attributed native ID")
	}

	connection := webConnection{stateDir: c.StateDir()}
	event := func(method, body string) {
		connection.observeLiveEvent(cr.Message{Method: method, Params: json.RawMessage(body)})
	}
	event("turn/started", fmt.Sprintf(`{"threadId":%q,"turn":{"id":"turn-one","status":"inProgress"}}`, p.Thread))
	event("item/started", fmt.Sprintf(`{"threadId":%q,"turnId":"turn-one","item":{"type":"userMessage","id":"question","clientId":%q}}`, p.Thread, request.nativeMessageID()))
	event("item/started", fmt.Sprintf(`{"threadId":%q,"turnId":"turn-one","item":{"type":"agentMessage","id":"reply"}}`, p.Thread))
	event("item/started", fmt.Sprintf(`{"threadId":%q,"turnId":"turn-one","item":{"type":"userMessage","id":"admin-question"}}`, p.Thread))
	event("item/completed", fmt.Sprintf(`{"threadId":%q,"turnId":"turn-one","item":{"type":"agentMessage","id":"reply","text":"prior"}}`, p.Thread))
	event("item/started", fmt.Sprintf(`{"threadId":%q,"turnId":"turn-one","item":{"type":"agentMessage","id":"next","text":"new"}}`, p.Thread))
	items := connection.live[p.Thread].turn.Items
	if len(items) != 2 || items[0].MemberAuthor == nil || items[0].MemberAuthor.ID != principal ||
		!items[1].AuthorKnown || items[1].MemberAuthor != nil {
		t.Fatalf("a steer must not relabel the streaming answer: %#v", items)
	}
}
