package webhost

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMemberLoginLeavesPrimaryUnchanged(t *testing.T) {
	dir := t.TempDir()
	if err := saveWebLogin(dir, "member-example", "fixture-password", true); err == nil {
		t.Fatal("a member could be created before primary setup")
	}
	if err := saveLogin(dir, "primary-example", "fixture-password"); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "login.json")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := saveWebLogin(dir, "Primary-Example", "fixture-password", true); err == nil {
		t.Fatal("a member could claim the primary user's name")
	}
	if err := saveWebLogin(dir, "member-example", "fixture-password", true); err != nil {
		t.Fatal(err)
	}
	if err := saveLogin(dir, "Member-Example", "other-password"); err == nil {
		t.Fatal("the primary login could claim a member's name")
	}
	unchanged, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(original, unchanged) {
		t.Fatal("member provisioning changed the primary login", err)
	}
	info, err := os.Stat(memberLoginPath(dir, "member-example"))
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("member credentials are not private", err)
	}
}

func TestLoginIsPrivateHashedAndRotates(t *testing.T) {
	dir := t.TempDir()
	if err := saveLogin(dir, "fixture", "fixture-password"); err != nil {
		t.Fatal(err)
	}
	filename := filepath.Join(dir, "login.json")
	b, err := os.ReadFile(filename)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "fixture-password") {
		t.Fatal("plaintext password persisted")
	}
	info, _ := os.Stat(filename)
	if info.Mode().Perm() != 0600 {
		t.Fatal("credentials are not private")
	}
	var before, after loginRecord
	if err = json.Unmarshal(b, &before); err != nil {
		t.Fatal(err)
	}
	if err = saveLogin(dir, "fixture", "fixture-password"); err != nil {
		t.Fatal(err)
	}
	b, _ = os.ReadFile(filename)
	_ = json.Unmarshal(b, &after)
	if before.Hash == after.Hash || before.Salt == after.Salt {
		t.Fatal("credential rotation reused salt")
	}
	if err = saveLogin(dir, "bad\nuser", "fixture-password"); err == nil {
		t.Fatal("invalid username accepted")
	}
}

func TestPublicOriginCannotExposeTheMeteorListener(t *testing.T) {
	for _, origin := range []string{"http://example.com", "https://u:p@example.com", "https://example.com/a", "https://example.com?x=1", "https://example.com#x", "https://example.com:99999"} {
		if _, err := httpsOrigin(origin); err == nil {
			t.Fatal("unsafe origin accepted", origin)
		}
	}
	value, err := httpsOrigin("https://203.0.113.10:8443/")
	if err != nil || value != "https://203.0.113.10:8443" {
		t.Fatal(value, err)
	}
	for _, address := range []string{"0.0.0.0:4317", "192.0.2.12:4317", "127.0.0.1:443"} {
		if _, err = listenAddress(Spec{Origin: value, Listen: address}); err == nil {
			t.Fatal("public listener accepted", address)
		}
	}
	if _, err = listenAddress(Spec{Origin: value, Listen: "127.0.0.1:4317"}); err != nil {
		t.Fatal(err)
	}
}

func TestAssignedLoginCannotDowngradeToOrdinaryMember(t *testing.T) {
	dir := t.TempDir()
	const username = "assigned-example"
	const thread = "aaaaaaaa-bbbb-4ccc-8ddd-000000000000"
	if err := saveLogin(dir, "owner-example", "fixture-password"); err != nil {
		t.Fatal(err)
	}
	if err := saveScopedLogin(dir, username, "fixture-password", true, thread, dir, ""); err != nil {
		t.Fatal(err)
	}
	assigned := filepath.Join(dir, "assigned-members", filepath.Base(memberLoginPath(dir, username)))
	original, err := readAssignedLogin(assigned, username)
	if err != nil {
		t.Fatal(err)
	}
	if err := bindAssignedLogin(dir, username, "project-runner"); err != nil {
		t.Fatal(err)
	}
	bound, err := readAssignedLogin(assigned, username)
	if err != nil || bound.Hash != original.Hash || bound.Salt != original.Salt ||
		bound.Thread != thread || bound.Workspace != dir || bound.Account != "project-runner" {
		t.Fatal("binding the Codex account did not preserve the login and grant", err)
	}
	if err := saveWebLogin(dir, username, "new-fixture-password", true); err != nil {
		t.Fatal(err)
	}
	ordinary := memberLoginPath(dir, username)
	if _, err := os.Stat(ordinary); !os.IsNotExist(err) {
		t.Fatal("an older server could authenticate the assigned login")
	}
	data, err := os.ReadFile(assigned)
	if err != nil {
		t.Fatal(err)
	}
	var row loginRecord
	if json.Unmarshal(data, &row) != nil || row.Thread != thread || row.Workspace != dir || row.Account != "project-runner" {
		t.Fatal("a password change lost the assignment")
	}
	if err := saveLogin(dir, username, "fixture-password"); err == nil {
		t.Fatal("assigned username was accepted for the administrator")
	}
}

func TestAssignedToolsAreAnExplicitGrantForOneBinding(t *testing.T) {
	dir := t.TempDir()
	const user, runner = "project-member", "project-account"
	const thread = "aaaaaaaa-bbbb-4ccc-8ddd-000000000001"
	if err := saveLogin(dir, "owner", "fixture-password"); err != nil {
		t.Fatal(err)
	}
	if err := saveScopedLogin(dir, user, "fixture-password", true, thread, dir, runner); err != nil {
		t.Fatal(err)
	}
	read := func() loginRecord {
		t.Helper()
		row, err := readAssignedLogin(filepath.Join(dir, "assigned-members", filepath.Base(memberLoginPath(dir, user))), user)
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	before := read()
	for _, pair := range [][2]string{{user, "other"}, {user, "default"}, {"other", runner}, {"owner", runner}} {
		if err := setAssignedTools(dir, pair[0], pair[1], true); err == nil {
			t.Fatal("granted to an unmatched login")
		}
	}
	if before.ExternalTools || read() != before {
		t.Fatal("unexpected default or mutated grant")
	}
	for _, on := range []bool{true, true, false, true} {
		if err := setAssignedTools(dir, user, runner, on); err != nil {
			t.Fatal(err)
		}
		want := before
		want.ExternalTools = on
		if read() != want {
			t.Fatal("changes escaped the tool setting")
		}
	}
	if err := saveWebLogin(dir, user, "new-fixture-password", true); err != nil || !read().ExternalTools {
		t.Fatal("a password change lost the policy", err)
	}
	if err := bindAssignedLogin(dir, user, "another"); err != nil || read().ExternalTools {
		t.Fatal("policy followed the account change", err)
	}
	if err := setAssignedTools(dir, user, "another", true); err != nil {
		t.Fatal(err)
	}
	if err := saveScopedLogin(dir, user, "fixture-password", true, "aaaaaaaa-bbbb-4ccc-8ddd-000000000002", dir, "another"); err != nil || read().ExternalTools {
		t.Fatal("policy followed the chat change", err)
	}
}

func TestAssignedWorkspaceToolsRequiresIsolatedRuntime(t *testing.T) {
	dir := t.TempDir()
	const user, account = "workspace-member", "workspace-account"
	const thread = "aaaaaaaa-bbbb-4ccc-8ddd-000000000001"
	if err := saveLogin(dir, "owner", "fixture-password"); err != nil {
		t.Fatal(err)
	}
	if err := saveScopedLogin(dir, user, "fixture-password", true, thread, dir, account); err != nil {
		t.Fatal(err)
	}
	if err := setAssignedWorkspaceTools(dir, user, account, true); err == nil {
		t.Fatal("workspace tools enabled without an isolated runtime")
	}
	if err := setAssignedTools(dir, user, account, true); err != nil {
		t.Fatal(err)
	}
	if err := setAssignedWorkspaceTools(dir, user, "other-account", true); err == nil {
		t.Fatal("workspace tools enabled for another account")
	}
	if err := setAssignedWorkspaceTools(dir, user, account, true); err != nil {
		t.Fatal(err)
	}
	read := func() loginRecord {
		t.Helper()
		row, err := readAssignedLogin(filepath.Join(dir, "assigned-members", filepath.Base(memberLoginPath(dir, user))), user)
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	if row := read(); !row.WorkspaceTools || row.Thread != thread || row.Workspace != dir || row.Account != account {
		t.Fatal("incorrect workspace assignment")
	}
	if err := saveWebLogin(dir, user, "new-fixture-password", true); err != nil || !read().WorkspaceTools {
		t.Fatal("password reset lost the same workspace grant", err)
	}
	if err := setAssignedTools(dir, user, account, false); err != nil || read().WorkspaceTools {
		t.Fatal("workspace tools survived revocation of the isolated runtime", err)
	}
}
