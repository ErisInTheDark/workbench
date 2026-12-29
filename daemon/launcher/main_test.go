// No exports. Verify both claim hooks hand their payload to the daemon, and that only the agy file hook refuses when
// Workbench cannot answer.
package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestClaimHooksAreRecognised(t *testing.T) {
	cases := []struct {
		args    []string
		hookEnv bool
		want    string
	}{
		{nil, true, applyPatchClaimHook},
		{[]string{"__hook", applyPatchClaimHook}, false, applyPatchClaimHook},
		{[]string{"__hook", fileChangeClaimHook}, false, fileChangeClaimHook},
		{[]string{"__hook", "other"}, false, ""},
		{nil, false, ""},
	}
	for _, c := range cases {
		if got := hookOf(c.args, c.hookEnv); got != c.want {
			t.Fatalf("hookOf(%v, %v) = %q, want %q", c.args, c.hookEnv, got, c.want)
		}
	}
}

func TestOnlyTheFileHookRefusesWhenWorkbenchCannotAnswer(t *testing.T) {
	var decision struct{ Decision string `json:"decision"` }
	if err := json.Unmarshal([]byte(hookFailureOutput(fileChangeClaimHook)), &decision); err != nil || decision.Decision != "deny" {
		t.Fatalf("file-change hook must deny when unanswered: %v %q", err, decision.Decision)
	}
	if got := hookFailureOutput(applyPatchClaimHook); got != "{}" {
		t.Fatalf("apply-patch hook must never block: %q", got)
	}
}

func TestFileHookForwardsItsPayload(t *testing.T) {
	received := ""
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if err := request.ParseForm(); err != nil { t.Error(err) }
		received = request.PostForm.Get("hookInput")
		response.Write([]byte("{}"))
	}))
	t.Cleanup(server.Close)
	payload := filepath.Join(t.TempDir(), "payload.json")
	if err := os.WriteFile(payload, []byte(`{"toolCall":{"name":"write_file"}}`), 0o600); err != nil { t.Fatal(err) }
	input, err := os.Open(payload)
	if err != nil { t.Fatal(err) }
	t.Cleanup(func() { input.Close() })
	stdin := os.Stdin
	os.Stdin = input
	t.Cleanup(func() { os.Stdin = stdin })
	if code := dispatch(commandOrigin{origin: server.URL}, t.TempDir(), []string{"__hook", fileChangeClaimHook}, fileChangeClaimHook); code != 0 {
		t.Fatalf("dispatch exited %d", code)
	}
	if received != `{"toolCall":{"name":"write_file"}}` {
		t.Fatalf("hook payload was not forwarded: %q", received)
	}
}
