package backend

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// stubCLI puts a fake backend CLI on PATH that records its argv per call.
func stubCLI(t *testing.T, name, script string) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("STUB_DIR", dir)
	return dir
}

func TestClaudeConversationResumesAcrossTurns(t *testing.T) {
	dir := stubCLI(t, "claude", `
printf -- '---call---\n' >> "$STUB_DIR/args.txt"
printf '%s\n' "$@" >> "$STUB_DIR/args.txt"
echo '{"type":"system","subtype":"init","session_id":"sess-abc"}'
echo '{"type":"assistant","message":{"content":[]}}'
echo '{"type":"result","result":"turn answer","is_error":false,"session_id":"sess-abc"}'
`)
	conv := &Conversation{Backend: "claude", Model: "claude-fable-5", Workdir: ".", SystemNote: "NOTE"}

	var events []string
	res := conv.Run(context.Background(), "first prompt", func(raw json.RawMessage) {
		events = append(events, string(raw))
	})
	if res.IsError || res.Result != "turn answer" {
		t.Fatalf("result %+v", res)
	}
	if conv.ResumeID() != "sess-abc" || res.ResumeID != "sess-abc" {
		t.Fatalf("session id not captured: %q", conv.ResumeID())
	}
	if len(events) != 3 {
		t.Fatalf("want 3 streamed events, got %d", len(events))
	}

	// Second turn resumes the same conversation.
	res = conv.Run(context.Background(), "second prompt", nil)
	if res.IsError {
		t.Fatalf("second turn: %+v", res)
	}
	args, _ := os.ReadFile(filepath.Join(dir, "args.txt"))
	calls := strings.Split(string(args), "---call---\n")
	if len(calls) != 3 { // leading empty + two calls
		t.Fatalf("want 2 calls, got %d", len(calls)-1)
	}
	if strings.Contains(calls[1], "--resume") {
		t.Fatalf("first call must not resume:\n%s", calls[1])
	}
	for _, want := range []string{"--resume\nsess-abc\n", "--output-format\nstream-json\n", "--verbose", "--append-system-prompt\nNOTE\n", "--model\nclaude-fable-5\n", "-p\nsecond prompt\n"} {
		if !strings.Contains(calls[2], want) {
			t.Fatalf("second call missing %q:\n%s", want, calls[2])
		}
	}
}

func TestClaudeBackendFailureIsExplicit(t *testing.T) {
	stubCLI(t, "claude", `
echo '{"type":"system","session_id":"s1"}'
exit 3
`)
	conv := &Conversation{Backend: "claude", Workdir: "."}
	res := conv.Run(context.Background(), "p", nil)
	if !res.IsError {
		t.Fatalf("exit 3 must be an error: %+v", res)
	}
	if !strings.Contains(res.Failure, "exit") && !strings.Contains(res.Failure, "no result event") {
		t.Fatalf("failure must name the cause: %+v", res)
	}
}

func TestCodexConversationResumesAcrossTurns(t *testing.T) {
	dir := stubCLI(t, "codex", `
printf -- '---call---\n' >> "$STUB_DIR/args.txt"
printf '%s\n' "$@" >> "$STUB_DIR/args.txt"
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--output-last-message" ]; then out="$a"; fi
  prev="$a"
done
echo '{"type":"thread.started","thread_id":"th-42"}'
echo '{"type":"item.completed","item":{}}'
printf 'codex answer' > "$out"
`)
	conv := &Conversation{Backend: "codex", Model: "gpt-5.6-sol", Workdir: "."}
	res := conv.Run(context.Background(), "first", nil)
	if res.IsError || res.Result != "codex answer" {
		t.Fatalf("result %+v", res)
	}
	if conv.ResumeID() != "th-42" {
		t.Fatalf("thread id not captured: %q", conv.ResumeID())
	}
	res = conv.Run(context.Background(), "second", nil)
	if res.IsError {
		t.Fatalf("second turn: %+v", res)
	}
	args, _ := os.ReadFile(filepath.Join(dir, "args.txt"))
	calls := strings.Split(string(args), "---call---\n")
	if strings.Contains(calls[1], "resume") {
		t.Fatalf("first call must not resume:\n%s", calls[1])
	}
	for _, want := range []string{"exec\nresume\nth-42\n", "-c\nmodel=\"gpt-5.6-sol\"\n", "--json\n"} {
		if !strings.Contains(calls[2], want) {
			t.Fatalf("second call missing %q:\n%s", want, calls[2])
		}
	}
}

func TestCodexLegacySessionConfiguredID(t *testing.T) {
	if id := codexThreadID(json.RawMessage(`{"id":"0","msg":{"type":"session_configured","session_id":"legacy-7"}}`)); id != "legacy-7" {
		t.Fatalf("legacy id %q", id)
	}
	if id := codexThreadID(json.RawMessage(`{"type":"item.completed"}`)); id != "" {
		t.Fatalf("unexpected id %q", id)
	}
}

func TestMalformedResumeIDRefused(t *testing.T) {
	conv := &Conversation{Backend: "claude", Workdir: "."}
	conv.SetResumeID("evil; rm -rf /")
	res := conv.Run(context.Background(), "p", nil)
	if !res.IsError || !strings.Contains(res.Failure, "unexpected shape") {
		t.Fatalf("malformed resume id must be refused: %+v", res)
	}
}

// A timed-out backend whose child still holds the stdout pipe open must not
// hang the turn: the process group is killed and WaitDelay bounds the wait.
func TestTimeoutKillsChildHoldingPipe(t *testing.T) {
	stubCLI(t, "claude", `
sleep 60 &
echo '{"type":"system","session_id":"s1"}'
wait
`)
	conv := &Conversation{Backend: "claude", Workdir: "."}
	ctx, cancel := context.WithTimeout(context.Background(), 1*time.Second)
	defer cancel()
	start := time.Now()
	res := conv.Run(ctx, "p", nil)
	elapsed := time.Since(start)
	if !res.IsError || !strings.Contains(res.Failure, "timeout") {
		t.Fatalf("want timeout failure, got %+v", res)
	}
	if elapsed > 15*time.Second {
		t.Fatalf("timed-out backend held the turn for %v", elapsed)
	}
}

func TestInterruptReportsInterrupted(t *testing.T) {
	stubCLI(t, "claude", `
echo '{"type":"system","session_id":"s1"}'
sleep 60
`)
	conv := &Conversation{Backend: "claude", Workdir: "."}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(300 * time.Millisecond)
		cancel()
	}()
	res := conv.Run(ctx, "p", nil)
	if !res.IsError || !strings.Contains(res.Failure, "interrupted") {
		t.Fatalf("want interrupted failure, got %+v", res)
	}
}
