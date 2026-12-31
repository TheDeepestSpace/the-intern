package session

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/backend"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/memory"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/protocol"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/runconfig"
)

func TestInitializeFailsWithoutBackendBinary(t *testing.T) {
	os.Unsetenv("APP_PRIVATE_KEY")
	ws := gitWorkspace(t)         // needs git on PATH, so build it before emptying PATH
	t.Setenv("PATH", t.TempDir()) // no claude anywhere

	h := startSession(t, mustJSON(t, baseConfig(ws)))
	h.send(protocol.Request{Type: "initialize", ID: "i"})
	ev := h.expect(protocol.EventError, false)
	if !strings.Contains(ev.Message, `"claude" executable`) {
		t.Fatalf("want missing-backend error, got %+v", ev)
	}
	h.in.Close()
	h.exitCode()
}

func TestInitializeFailsOnUnknownWorkerUser(t *testing.T) {
	claudeSessionStub(t)
	os.Unsetenv("APP_PRIVATE_KEY")
	ws := gitWorkspace(t)

	cfg := baseConfig(ws)
	cfg.Worker = runconfig.Worker{User: "no-such-user-the-intern-test"}
	h := startSession(t, mustJSON(t, cfg))
	h.send(protocol.Request{Type: "initialize", ID: "i"})
	ev := h.expect(protocol.EventError, false)
	if !strings.Contains(ev.Message, "worker user") {
		t.Fatalf("want worker lookup error, got %+v", ev)
	}
	h.in.Close()
	h.exitCode()
}

func TestInitializeFailsOnUnwritableWorkspace(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root can write anything; covered by the image integration tests")
	}
	claudeSessionStub(t)
	os.Unsetenv("APP_PRIVATE_KEY")
	ws := gitWorkspace(t)
	if err := os.Chmod(ws, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(ws, 0o700) })

	h := startSession(t, mustJSON(t, baseConfig(ws)))
	h.send(protocol.Request{Type: "initialize", ID: "i"})
	ev := h.expect(protocol.EventError, false)
	if !strings.Contains(ev.Message, "not writable") {
		t.Fatalf("want unwritable-workspace error, got %+v", ev)
	}
	h.in.Close()
	h.exitCode()
}

func TestValidateWritable(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root can write anything")
	}
	dir := t.TempDir()
	if err := validateWritable(dir, "workdir", nil); err != nil {
		t.Fatalf("own tempdir must validate: %v", err)
	}
	ro := filepath.Join(dir, "ro")
	if err := os.Mkdir(ro, 0o500); err != nil {
		t.Fatal(err)
	}
	if err := validateWritable(ro, "workdir", nil); err == nil || !strings.Contains(err.Error(), "not writable") {
		t.Fatalf("read-only dir must fail: %v", err)
	}
	if err := validateWritable(filepath.Join(dir, "missing"), "workdir", nil); err == nil {
		t.Fatal("missing path must fail")
	}
}

func TestBackendBinaryNames(t *testing.T) {
	for backendName, bin := range map[string]string{"claude": "claude", "agy": "claude", "codex": "codex"} {
		if got := backendBinary(backendName); got != bin {
			t.Fatalf("backendBinary(%q) = %q, want %q", backendName, got, bin)
		}
	}
}

// mintServer is a scriptable GitHub API stand-in: counts mints, can be told
// to fail, and hands out tokens that expire immediately so every Token() call
// re-mints.
type mintServer struct {
	mu    sync.Mutex
	mints int
	fail  bool
	srv   *httptest.Server
}

func newMintServer(t *testing.T) *mintServer {
	t.Helper()
	m := &mintServer{}
	m.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.URL.Path, "/access_tokens") {
			http.NotFound(w, r)
			return
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.fail {
			http.Error(w, `{"message":"boom"}`, http.StatusInternalServerError)
			return
		}
		m.mints++
		fmt.Fprintf(w, `{"token":"tok-%d","expires_at":%q}`, m.mints, time.Now().Add(time.Second).Format(time.RFC3339))
	}))
	t.Cleanup(m.srv.Close)
	return m
}

func (m *mintServer) setFail(fail bool) {
	m.mu.Lock()
	m.fail = fail
	m.mu.Unlock()
}

// newGitHubSession builds an initialized Session with managed GitHub auth the
// way New does, without New's supervisor/worker gate (a non-root test process
// cannot host a distinct worker uid; the image integration tests cover that).
func newGitHubSession(t *testing.T, m *mintServer, out *protocol.Writer) *Session {
	t.Helper()
	t.Setenv("APP_ID", "1234")
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	pemStr := string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)}))
	t.Setenv("APP_PRIVATE_KEY", pemStr)
	gh := &GitHubConfig{
		Access:         []runconfig.AccessEntry{{Repo: "octo/repo", Scope: "read/write"}},
		InstallationID: "42",
		APIBase:        m.srv.URL,
	}
	ts, err := tokenSourceFromEnv(gh)
	if err != nil {
		t.Fatal(err)
	}
	mem, err := memory.Open(runconfig.MemorySpec{Kind: "none"})
	if err != nil {
		t.Fatal(err)
	}
	s := &Session{
		cfg: Config{
			Backend:            "claude",
			TurnTimeoutSeconds: 30,
			GitHub:             gh,
		},
		out:     out,
		mem:     mem,
		tokens:  ts,
		workdir: t.TempDir(),
	}
	s.conv = &backend.Conversation{Backend: "claude", Workdir: s.workdir, EnvFn: s.workerEnv}
	return s
}

func decodeEvents(t *testing.T, buf *bytes.Buffer) []protocol.Event {
	t.Helper()
	var evs []protocol.Event
	sc := bufio.NewScanner(bytes.NewReader(buf.Bytes()))
	sc.Buffer(make([]byte, 64*1024), 10*1024*1024)
	for sc.Scan() {
		var ev protocol.Event
		if err := json.Unmarshal(sc.Bytes(), &ev); err != nil {
			t.Fatalf("bad event %q: %v", sc.Text(), err)
		}
		evs = append(evs, ev)
	}
	return evs
}

func lastAnswer(t *testing.T, evs []protocol.Event) protocol.Event {
	t.Helper()
	for i := len(evs) - 1; i >= 0; i-- {
		if evs[i].Event == protocol.EventAnswer {
			return evs[i]
		}
	}
	t.Fatalf("no answer event in %+v", evs)
	return protocol.Event{}
}

func TestTurnFailsClosedWhenTokenRenewalFails(t *testing.T) {
	stubDir := claudeSessionStub(t)
	t.Setenv("GH_TOKEN", "inherited-ambient-token")
	t.Setenv("GITHUB_TOKEN", "inherited-ambient-token")

	m := newMintServer(t)
	var buf bytes.Buffer
	s := newGitHubSession(t, m, protocol.NewWriter(&buf))

	// Turn 1: a fresh token is minted and handed to the backend; the
	// inherited ambient tokens never reach it.
	s.Turn(context.Background(), "t-1", "hello", nil)
	ans := lastAnswer(t, decodeEvents(t, &buf))
	if ans.IsError == nil || *ans.IsError {
		t.Fatalf("turn 1 should succeed: %+v", ans)
	}
	env, _ := os.ReadFile(filepath.Join(stubDir, "env.txt"))
	if !strings.Contains(string(env), "GH_TOKEN=tok-1\n") || !strings.Contains(string(env), "GITHUB_TOKEN=tok-1\n") {
		t.Fatalf("backend must see the minted token:\n%s", env)
	}
	if strings.Contains(string(env), "inherited-ambient-token") {
		t.Fatalf("inherited credentials leaked to the backend:\n%s", env)
	}

	// Turn 2: renewal fails (the 1s expiry forces a re-mint) -> the turn
	// fails closed with an explicit failure and no backend process runs.
	m.setFail(true)
	os.Remove(filepath.Join(stubDir, "env.txt"))
	buf.Reset()
	s.Turn(context.Background(), "t-2", "again", nil)
	ans = lastAnswer(t, decodeEvents(t, &buf))
	if ans.IsError == nil || !*ans.IsError || !strings.Contains(ans.Failure, "failing closed") {
		t.Fatalf("turn 2 must fail closed: %+v", ans)
	}
	if _, err := os.Stat(filepath.Join(stubDir, "env.txt")); err == nil {
		t.Fatal("backend must not have been spawned on renewal failure")
	}

	// Turn 3: renewal recovers; the turn runs on the fresh token.
	m.setFail(false)
	buf.Reset()
	s.Turn(context.Background(), "t-3", "recovered", nil)
	ans = lastAnswer(t, decodeEvents(t, &buf))
	if ans.IsError == nil || *ans.IsError {
		t.Fatalf("turn 3 should succeed: %+v", ans)
	}
	env, _ = os.ReadFile(filepath.Join(stubDir, "env.txt"))
	if !strings.Contains(string(env), "GH_TOKEN=tok-2\n") {
		t.Fatalf("turn 3 must run on a freshly minted token:\n%s", env)
	}
}

func TestWorkerEnvStripsAmbientTokensWithManagedAuth(t *testing.T) {
	t.Setenv("GH_TOKEN", "ambient")
	t.Setenv("GITHUB_TOKEN", "ambient")
	m := newMintServer(t)
	var buf bytes.Buffer
	s := newGitHubSession(t, m, protocol.NewWriter(&buf))

	env, err := s.workerEnv()
	if err != nil {
		t.Fatal(err)
	}
	joined := "\n" + strings.Join(env, "\n") + "\n"
	if strings.Contains(joined, "ambient") {
		t.Fatalf("ambient tokens must be stripped:\n%s", joined)
	}
	if !strings.Contains(joined, "\nGH_TOKEN=tok-1\n") || !strings.Contains(joined, "\nGITHUB_TOKEN=tok-1\n") {
		t.Fatalf("minted token missing:\n%s", joined)
	}

	// And with renewal failing, no env at all (fail closed).
	m.setFail(true)
	if _, err := s.workerEnv(); err == nil || !strings.Contains(err.Error(), "failing closed") {
		t.Fatalf("want fail-closed error, got %v", err)
	}
}
