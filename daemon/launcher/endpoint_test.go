// No exports. Verify host fallback trusts only the live, token-verified host and never serves the hook.
package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

const testHostInstance = "6e1a6f64-af71-4639-b997-65d8f314b352"
const testHostToken = "7502f4979b870af8d6c5294c5d3ab2250fe55913eef92f8c3bf6d035fbd90fdb"

func hostFixture(t *testing.T, reported string) string {
	t.Helper()
	var origin string
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/healthz" || request.Header.Get("Authorization") != "Bearer "+testHostToken {
			response.WriteHeader(http.StatusForbidden)
			return
		}
		json.NewEncoder(response).Encode(daemonEndpoint{Version: 1, InstanceID: reported, PID: 42, Origin: origin})
	}))
	t.Cleanup(server.Close)
	origin = server.URL
	root := t.TempDir()
	t.Setenv("WORKBENCH_DATA_ROOT", root)
	publication, _ := json.Marshal(hostEndpoint{Version: 1, InstanceID: testHostInstance, PID: 42, Origin: origin, Token: testHostToken})
	if err := os.MkdirAll(filepath.Join(root, "service"), 0o700); err != nil { t.Fatal(err) }
	if err := os.WriteFile(filepath.Join(root, "service", "runtime.json"), publication, 0o600); err != nil { t.Fatal(err) }
	return origin
}

func TestHostFallbackUsesTheVerifiedHost(t *testing.T) {
	origin := hostFixture(t, testHostInstance)
	resolved, err := resolveHostOrigin()
	if err != nil || resolved != origin { t.Fatalf("live host was not resolved: %v", err) }
}

func TestHostFallbackRejectsAReplacedHost(t *testing.T) {
	hostFixture(t, "8a87278e-9726-433b-aad8-a0a0372cf066")
	if _, err := resolveHostOrigin(); err == nil { t.Fatal("a host with another identity was trusted") }
}

func TestCommandTargetFallsBackOnlyOutsideTheHook(t *testing.T) {
	origin := hostFixture(t, testHostInstance)
	target, err := commandTarget(false)
	if err != nil || target.origin != origin || !target.viaHost { t.Fatalf("sleeping daemon did not fall back to the host: %v", err) }
	if _, err := commandTarget(true); err == nil { t.Fatal("the hook woke the daemon through the host") }
}
