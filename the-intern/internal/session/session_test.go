package session

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/protocol"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/runconfig"
)

func stubCLI(t *testing.T, name, script string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("STUB_DIR", dir)
	return dir
}

func gitWorkspace(t *testing.T) string {
	t.Helper()
	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "convo.md"), []byte("prior context\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init", "-q"}, {"config", "user.name", "t"}, {"config", "user.email", "t@t"}, {"add", "convo.md"}, {"commit", "-q", "-m", "init"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = ws
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	return ws
}

// harness drives ServeStdio over pipes.
type harness struct {
	t      *testing.T
	in     io.WriteCloser
	events chan protocol.Event
	exit   chan int
}

func startSession(t *testing.T, fileConfig []byte) *harness {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	h := &harness{t: t, in: inW, events: make(chan protocol.Event, 256), exit: make(chan int, 1)}
	go func() {
		h.exit <- ServeStdio(fileConfig, inR, outW, "test")
		outW.Close()
	}()
	go func() {
		sc := bufio.NewScanner(outR)
		sc.Buffer(make([]byte, 64*1024), 10*1024*1024)
		for sc.Scan() {
			var ev protocol.Event
			if err := json.Unmarshal(sc.Bytes(), &ev); err != nil {
				t.Errorf("bad event line %q: %v", sc.Text(), err)
				continue
			}
			h.events <- ev
		}
		close(h.events)
	}()
	return h
}

func (h *harness) send(req protocol.Request) {
	h.t.Helper()
	raw, err := json.Marshal(req)
	if err != nil {
		h.t.Fatal(err)
	}
	if _, err := h.in.Write(append(raw, '\n')); err != nil {
		h.t.Fatal(err)
	}
}

// expect waits for the next event of the given name, failing on anything
// unexpected other than progress/checkpoint noise when skipNoise is set.
func (h *harness) expect(name string, skipNoise bool) protocol.Event {
	h.t.Helper()
	deadline := time.After(30 * time.Second)
	for {
		select {
		case ev, ok := <-h.events:
			if !ok {
				h.t.Fatalf("event stream closed while waiting for %q", name)
			}
			if ev.Event == name {
				return ev
			}
			if skipNoise && (ev.Event == protocol.EventProgress || ev.Event == protocol.EventCheckpoint || ev.Event == protocol.EventTurnStarted) {
				continue
			}
			h.t.Fatalf("waiting for %q, got %+v", name, ev)
		case <-deadline:
			h.t.Fatalf("timed out waiting for %q", name)
		}
	}
}

func (h *harness) exitCode() int {
	h.t.Helper()
	select {
	case code := <-h.exit:
		return code
	case <-time.After(30 * time.Second):
		h.t.Fatal("session did not exit")
		return -1
	}
}

func claudeSessionStub(t *testing.T) string {
	return stubCLI(t, "claude", `
printf -- '---call---\n' >> "$STUB_DIR/args.txt"
printf '%s\n' "$@" >> "$STUB_DIR/args.txt"
env > "$STUB_DIR/env.txt"
echo '{"type":"system","subtype":"init","session_id":"sess-e2e"}'
echo "$(date +%s) turn ran" >> convo.md
echo '{"type":"result","result":"the answer","is_error":false,"session_id":"sess-e2e"}'
`)
}

func baseConfig(ws string) Config {
	return Config{
		Backend:            "claude",
		TurnTimeoutSeconds: 60,
		Instructions:       "INSTR",
		Memory:             runconfig.MemorySpec{Kind: "chat", Key: "test:1", Dir: ws, File: "convo.md", Adopt: true},
	}
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestSessionEndToEnd(t *testing.T) {
	stubDir := claudeSessionStub(t)
	ws := gitWorkspace(t)
	os.Unsetenv("APP_PRIVATE_KEY")

	h := startSession(t, mustJSON(t, baseConfig(ws)))
	h.send(protocol.Request{Type: "initialize", ID: "init-1"})

	ready := h.expect(protocol.EventReady, false)
	if ready.ID != "init-1" || ready.Protocol != protocol.Version || ready.Backend != "claude" || ready.MemoryKey != "test:1" {
		t.Fatalf("ready %+v", ready)
	}

	// Turn 1: instructions + loaded memory + message reach the backend.
	h.send(protocol.Request{Type: "turn", ID: "t-1", Message: "hello there"})
	started := h.expect(protocol.EventTurnStarted, false)
	if started.Turn != 1 || started.ID != "t-1" {
		t.Fatalf("turn_started %+v", started)
	}
	prog := h.expect(protocol.EventProgress, false)
	if prog.Stage != "backend_started" {
		t.Fatalf("progress %+v", prog)
	}
	// The per-turn checkpoint is reported before the terminal answer event.
	cp := h.expect(protocol.EventCheckpoint, true)
	if cp.OK == nil || !*cp.OK {
		t.Fatalf("checkpoint %+v", cp)
	}
	answer := h.expect(protocol.EventAnswer, true)
	if answer.Result != "the answer" || answer.IsError == nil || *answer.IsError || answer.Turn != 1 {
		t.Fatalf("answer %+v", answer)
	}

	// Turn 2 resumes the same conversation with the message alone.
	h.send(protocol.Request{Type: "turn", ID: "t-2", Message: "follow-up"})
	answer = h.expect(protocol.EventAnswer, true)
	if answer.Turn != 2 || *answer.IsError {
		t.Fatalf("answer 2 %+v", answer)
	}
	args, _ := os.ReadFile(filepath.Join(stubDir, "args.txt"))
	calls := strings.Split(string(args), "---call---\n")
	if len(calls) != 3 {
		t.Fatalf("want 2 backend calls, got %d", len(calls)-1)
	}
	if !strings.Contains(calls[1], "INSTR") || !strings.Contains(calls[1], "prior context") || !strings.Contains(calls[1], "hello there") {
		t.Fatalf("first prompt must carry instructions+memory+message:\n%s", calls[1])
	}
	if !strings.Contains(calls[2], "--resume\nsess-e2e\n") {
		t.Fatalf("second call must resume:\n%s", calls[2])
	}
	if strings.Contains(calls[2], "INSTR") {
		t.Fatalf("resumed turn must not resend instructions:\n%s", calls[2])
	}

	// Memory was checkpointed: the agent's convo.md append is committed.
	log := exec.Command("git", "log", "--oneline")
	log.Dir = ws
	out, err := log.CombinedOutput()
	if err != nil || strings.Count(string(out), "\n") < 2 {
		t.Fatalf("expected checkpoint commits, got:\n%s (%v)", out, err)
	}

	// Graceful shutdown.
	h.send(protocol.Request{Type: "shutdown", ID: "s-1"})
	sd := h.expect(protocol.EventShutdown, true)
	if sd.Reason != "client_request" || sd.OK == nil || !*sd.OK {
		t.Fatalf("shutdown %+v", sd)
	}
	if code := h.exitCode(); code != 0 {
		t.Fatalf("exit code %d", code)
	}
}

func TestSessionRequestOrdering(t *testing.T) {
	claudeSessionStub(t)
	ws := gitWorkspace(t)
	os.Unsetenv("APP_PRIVATE_KEY")

	h := startSession(t, nil) // no --config: initialize must carry it

	// Turn before initialize is rejected.
	h.send(protocol.Request{Type: "turn", ID: "early", Message: "hi"})
	ev := h.expect(protocol.EventError, false)
	if ev.ID != "early" || !strings.Contains(ev.Message, "not initialized") {
		t.Fatalf("error %+v", ev)
	}

	// Initialize without config (and no --config) is rejected.
	h.send(protocol.Request{Type: "initialize", ID: "i-0"})
	if ev = h.expect(protocol.EventError, false); !strings.Contains(ev.Message, "no config") {
		t.Fatalf("error %+v", ev)
	}

	// Inline config initializes.
	h.send(protocol.Request{Type: "initialize", ID: "i-1", Config: mustJSON(t, baseConfig(ws))})
	h.expect(protocol.EventReady, false)

	// Double initialize is rejected.
	h.send(protocol.Request{Type: "initialize", ID: "i-2", Config: mustJSON(t, baseConfig(ws))})
	if ev = h.expect(protocol.EventError, false); !strings.Contains(ev.Message, "already initialized") {
		t.Fatalf("error %+v", ev)
	}

	// Interrupt with no active turn is rejected; unknown types are reported.
	h.send(protocol.Request{Type: "interrupt", ID: "x-1"})
	if ev = h.expect(protocol.EventError, false); !strings.Contains(ev.Message, "no active turn") {
		t.Fatalf("error %+v", ev)
	}
	h.send(protocol.Request{Type: "banana", ID: "b-1"})
	if ev = h.expect(protocol.EventError, false); !strings.Contains(ev.Message, "unknown request type") {
		t.Fatalf("error %+v", ev)
	}

	h.send(protocol.Request{Type: "shutdown"})
	h.expect(protocol.EventShutdown, true)
	h.exitCode()
}

func TestSessionInterruptAndBusy(t *testing.T) {
	stubCLI(t, "claude", `
echo '{"type":"system","session_id":"s-slow"}'
sleep 60
`)
	ws := gitWorkspace(t)
	os.Unsetenv("APP_PRIVATE_KEY")

	h := startSession(t, mustJSON(t, baseConfig(ws)))
	h.send(protocol.Request{Type: "initialize", ID: "i"})
	h.expect(protocol.EventReady, false)

	h.send(protocol.Request{Type: "turn", ID: "t-slow", Message: "spin"})
	h.expect(protocol.EventTurnStarted, false)

	// A second turn while one is active is refused.
	h.send(protocol.Request{Type: "turn", ID: "t-2", Message: "nope"})
	ev := h.expect(protocol.EventError, true)
	if ev.ID != "t-2" || !strings.Contains(ev.Message, "already active") {
		t.Fatalf("busy error %+v", ev)
	}

	// Interrupt kills the backend and reports it.
	start := time.Now()
	h.send(protocol.Request{Type: "interrupt", ID: "x"})
	intr := h.expect(protocol.EventInterrupted, true)
	if intr.ID != "t-slow" || intr.Turn != 1 {
		t.Fatalf("interrupted %+v", intr)
	}
	if elapsed := time.Since(start); elapsed > 15*time.Second {
		t.Fatalf("interrupt took %v", elapsed)
	}

	// The session is usable again afterwards.
	h.send(protocol.Request{Type: "shutdown"})
	h.expect(protocol.EventShutdown, true)
	h.exitCode()
}

func TestSessionStdinClosureShutsDown(t *testing.T) {
	claudeSessionStub(t)
	ws := gitWorkspace(t)
	os.Unsetenv("APP_PRIVATE_KEY")

	h := startSession(t, mustJSON(t, baseConfig(ws)))
	h.send(protocol.Request{Type: "initialize", ID: "i"})
	h.expect(protocol.EventReady, false)

	h.in.Close()
	sd := h.expect(protocol.EventShutdown, true)
	if sd.Reason != "stdin_closed" {
		t.Fatalf("shutdown %+v", sd)
	}
	if code := h.exitCode(); code != 0 {
		t.Fatalf("exit %d", code)
	}
}

func TestSessionTurnTimeoutIsExplicitFailure(t *testing.T) {
	stubCLI(t, "claude", `
echo '{"type":"system","session_id":"s"}'
sleep 60
`)
	ws := gitWorkspace(t)
	os.Unsetenv("APP_PRIVATE_KEY")

	cfg := baseConfig(ws)
	cfg.TurnTimeoutSeconds = 1
	h := startSession(t, mustJSON(t, cfg))
	h.send(protocol.Request{Type: "initialize", ID: "i"})
	h.expect(protocol.EventReady, false)

	h.send(protocol.Request{Type: "turn", ID: "t", Message: "slow"})
	answer := h.expect(protocol.EventAnswer, true)
	if answer.IsError == nil || !*answer.IsError || !strings.Contains(answer.Failure, "timeout") {
		t.Fatalf("timeout answer %+v", answer)
	}

	h.send(protocol.Request{Type: "shutdown"})
	h.expect(protocol.EventShutdown, true)
	h.exitCode()
}

func TestSupervisorRuleAtInitialize(t *testing.T) {
	ws := gitWorkspace(t)
	t.Setenv("APP_PRIVATE_KEY", "secret")

	h := startSession(t, mustJSON(t, baseConfig(ws)))
	h.send(protocol.Request{Type: "initialize", ID: "i"})
	ev := h.expect(protocol.EventError, false)
	if !strings.Contains(ev.Message, "worker.user") {
		t.Fatalf("supervisor rule error %+v", ev)
	}
	h.send(protocol.Request{Type: "shutdown"})
	h.expect(protocol.EventShutdown, true)
	h.exitCode()
}

func TestWorkerEnvOverridesAndStateDir(t *testing.T) {
	t.Setenv("APP_PRIVATE_KEY", "secret")
	t.Setenv("WEBHOOK_SECRET", "hook")
	t.Setenv("CUSTOM_SECRET", "x")
	t.Setenv("KEEP_ME", "y")
	state := t.TempDir()
	s := &Session{cfg: Config{
		StateDir: state,
		Worker:   runconfig.Worker{StripEnv: []string{"CUSTOM_SECRET"}},
	}}
	env, err := s.workerEnv()
	if err != nil {
		t.Fatal(err)
	}
	joined := "\n" + strings.Join(env, "\n") + "\n"
	for _, banned := range []string{"\nAPP_PRIVATE_KEY=", "\nWEBHOOK_SECRET=", "\nCUSTOM_SECRET="} {
		if strings.Contains(joined, banned) {
			t.Fatalf("env leaked %s", banned)
		}
	}
	if !strings.Contains(joined, "\nKEEP_ME=y\n") {
		t.Fatal("unrelated env must pass through")
	}
	if !strings.Contains(joined, "\nCLAUDE_CONFIG_DIR="+filepath.Join(state, "claude")+"\n") ||
		!strings.Contains(joined, "\nCODEX_HOME="+filepath.Join(state, "codex")+"\n") {
		t.Fatalf("state dir credential paths missing:\n%s", joined)
	}
}

func TestLoadConfigValidation(t *testing.T) {
	if _, err := LoadConfig([]byte(`{"backend":"banana","turn_timeout_seconds":60}`)); err == nil {
		t.Fatal("unknown backend must fail closed")
	}
	if _, err := LoadConfig([]byte(`{"backend":"claude"}`)); err == nil {
		t.Fatal("missing timeout must fail closed")
	}
	if _, err := LoadConfig([]byte(`{"backend":"claude","turn_timeout_seconds":60,"bogus":1}`)); err == nil {
		t.Fatal("unknown fields must be rejected")
	}
	cfg, err := LoadConfig([]byte(`{"backend":"claude","turn_timeout_seconds":60}`))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Checkpoint != "turn" || cfg.Memory.Kind != "none" || cfg.Name != "session" {
		t.Fatalf("defaults %+v", cfg)
	}
}

func TestPersistentCredentialDirsPrepared(t *testing.T) {
	state := t.TempDir()
	if err := prepareStateDir(state, ""); err != nil {
		t.Fatal(err)
	}
	for _, sub := range []string{"claude", "codex"} {
		st, err := os.Stat(filepath.Join(state, sub))
		if err != nil || !st.IsDir() {
			t.Fatalf("%s: %v", sub, err)
		}
		if st.Mode().Perm() != 0o700 {
			t.Fatalf("%s is %v, want 0700", sub, st.Mode().Perm())
		}
	}
}
