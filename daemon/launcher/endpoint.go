// No exports. Local daemon discovery so wb follows daemon restarts without trusting an inherited origin;
// commands other than the apply-patch hook fall back to the host, whose proxy wakes a sleeping daemon.
// Mirrors package/workbench-data-root.mjs, shared/http/workbench-daemon-endpoint.ts,
// shared/process/workbench-daemon-endpoint.ts and shared/process/verify-workbench-daemon-endpoint.ts.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	maxPublicationBytes = 16_384
	healthTimeout       = 2 * time.Second
)

var uuidPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

type daemonEndpoint struct {
	Version    int    `json:"version"`
	InstanceID string `json:"instanceId"`
	PID        int64  `json:"pid"`
	Origin     string `json:"origin"`
}

func resolveOrigin() (string, error) {
	root, err := dataRoot()
	if err != nil {
		return "", err
	}
	endpoint, err := readEndpoint(filepath.Join(root, "daemon", "runtime.json"))
	if err != nil {
		return "", err
	}
	if endpoint == nil {
		return "", errors.New("The Workbench daemon has not published an endpoint.")
	}
	if err := verifyEndpoint(*endpoint); err != nil {
		return "", fmt.Errorf("The published daemon endpoint is stale or unreachable (%v) Run `wb ports` to inspect active listeners; do not restart Workbench automatically.", err)
	}
	return endpoint.Origin, nil
}

// The host's publication (service/runtime.json); its local proxy wakes a sleeping daemon on demand.
type hostEndpoint struct {
	Version    int    `json:"version"`
	InstanceID string `json:"instanceId"`
	PID        int64  `json:"pid"`
	Origin     string `json:"origin"`
	Token      string `json:"token"`
}

type commandOrigin struct {
	origin  string
	viaHost bool
}

// The apply-patch hook never wakes the daemon; other commands reach a sleeping daemon through its host.
func commandTarget(hook bool) (commandOrigin, error) {
	origin, err := resolveOrigin()
	if err == nil {
		return commandOrigin{origin: origin}, nil
	}
	if hook {
		return commandOrigin{}, err
	}
	host, hostErr := resolveHostOrigin()
	if hostErr != nil {
		return commandOrigin{}, fmt.Errorf("%v The Workbench host is unavailable too (%v)", err, hostErr)
	}
	return commandOrigin{origin: host, viaHost: true}, nil
}

func resolveHostOrigin() (string, error) {
	root, err := dataRoot()
	if err != nil {
		return "", err
	}
	data, err := readPublication(filepath.Join(root, "service", "runtime.json"))
	if err != nil {
		return "", err
	}
	if data == nil {
		return "", errors.New("The Workbench host has not published an endpoint.")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var host hostEndpoint
	if err := decoder.Decode(&host); err != nil || host.Version != 1 || !uuidPattern.MatchString(host.InstanceID) ||
		host.PID < 1 || !isLoopbackOrigin(host.Origin) || len(host.Token) != 64 {
		return "", errors.New("Workbench host endpoint is invalid.")
	}
	request, err := http.NewRequest(http.MethodGet, host.Origin+"/healthz", nil)
	if err != nil {
		return "", err
	}
	request.Header.Set("Authorization", "Bearer "+host.Token)
	if err := verifyHealth(request, daemonEndpoint{Version: host.Version, InstanceID: host.InstanceID, PID: host.PID, Origin: host.Origin}); err != nil {
		return "", err
	}
	return host.Origin, nil
}

func dataRoot() (string, error) {
	if override := strings.TrimSpace(os.Getenv("WORKBENCH_DATA_ROOT")); override != "" {
		return filepath.Abs(override)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("Workbench data root could not be resolved: %w", err)
	}
	if runtime.GOOS == "windows" {
		base := strings.TrimSpace(os.Getenv("LOCALAPPDATA"))
		if base == "" {
			base = filepath.Join(home, "AppData", "Local")
		}
		return filepath.Abs(filepath.Join(base, "inthedark", "wb"))
	}
	base := strings.TrimSpace(os.Getenv("XDG_DATA_HOME"))
	if base == "" || !filepath.IsAbs(base) {
		base = filepath.Join(home, ".local", "share")
	}
	return filepath.Join(base, "inthedark", "wb"), nil
}

// Returns nil data when nothing is published.
func readPublication(file string) ([]byte, error) {
	handle, err := os.Open(file)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("Endpoint %s could not be opened.", filepath.Base(filepath.Dir(file)))
	}
	defer handle.Close()
	data, err := io.ReadAll(io.LimitReader(handle, maxPublicationBytes+1))
	if err != nil {
		return nil, fmt.Errorf("Endpoint %s could not be opened.", filepath.Base(filepath.Dir(file)))
	}
	if len(data) > maxPublicationBytes {
		return nil, fmt.Errorf("Endpoint %s exceeds its size limit.", filepath.Base(filepath.Dir(file)))
	}
	return data, nil
}

func readEndpoint(file string) (*daemonEndpoint, error) {
	data, err := readPublication(file)
	if err != nil || data == nil {
		return nil, err
	}
	endpoint, err := parseEndpoint(data)
	if err != nil {
		return nil, errors.New("Local daemon endpoint is invalid.")
	}
	return &endpoint, nil
}

func verifyEndpoint(published daemonEndpoint) error {
	request, err := http.NewRequest(http.MethodGet, published.Origin+"/healthz", nil)
	if err != nil {
		return err
	}
	return verifyHealth(request, published)
}

// A publication is only trusted while its health response still names the same process instance.
func verifyHealth(request *http.Request, published daemonEndpoint) error {
	client := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("redirected") },
		Timeout:       healthTimeout,
		Transport:     &http.Transport{},
	}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return errors.New("Health endpoint is unavailable.")
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, maxPublicationBytes+1))
	if err != nil {
		return err
	}
	if len(data) > maxPublicationBytes {
		return errors.New("Health response exceeds its size limit.")
	}
	actual, err := parseEndpoint(data)
	if err != nil {
		return errors.New("Health response is invalid.")
	}
	if actual != published {
		return errors.New("Health identity does not match its publication.")
	}
	return nil
}

func parseEndpoint(data []byte) (daemonEndpoint, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var endpoint daemonEndpoint
	if err := decoder.Decode(&endpoint); err != nil {
		return endpoint, err
	}
	if decoder.More() {
		return endpoint, errors.New("trailing data")
	}
	if endpoint.Version != 1 || !uuidPattern.MatchString(endpoint.InstanceID) || endpoint.PID < 1 || !isLoopbackOrigin(endpoint.Origin) {
		return endpoint, errors.New("invalid endpoint")
	}
	return endpoint, nil
}

func isLoopbackOrigin(value string) bool {
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme != "http" || parsed.Hostname() != "127.0.0.1" {
		return false
	}
	port, err := strconv.Atoi(parsed.Port())
	return err == nil && port > 0 && port <= 65_535 && value == "http://127.0.0.1:"+strconv.Itoa(port)
}
