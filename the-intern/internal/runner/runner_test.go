package runner

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/runconfig"
)

func TestAssemblePrompt(t *testing.T) {
	dir := t.TempDir()
	promptFile := filepath.Join(dir, "telegram.md")
	styleFile := filepath.Join(dir, "style.md")
	if err := os.WriteFile(promptFile, []byte("INSTRUCTIONS"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(styleFile, []byte("STYLE"), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg := runconfig.RunConfig{
		Prompt:       runconfig.PromptSource{LocalPath: promptFile},
		PromptAppend: []string{"SNIPPET"},
		StyleFile:    styleFile,
	}
	got, err := AssemblePrompt(cfg, "CONVO", "MESSAGE")
	if err != nil {
		t.Fatal(err)
	}
	// Same shape as the inline assembly in telegram-session.yml.
	want := "INSTRUCTIONS\n\nSNIPPET\n\nSTYLE\n\nPrior Conversation Summary (from convo.md):\nCONVO\n\nNew Telegram Message:\nMESSAGE"
	if got != want {
		t.Fatalf("got:\n%q\nwant:\n%q", got, want)
	}

	// Missing style file is tolerated (ENOENT ignored, like the workflow).
	cfg.StyleFile = filepath.Join(dir, "missing.md")
	if _, err := AssemblePrompt(cfg, "", ""); err != nil {
		t.Fatal(err)
	}

	// Inline prompt text when no prompt file is configured.
	cfg2 := runconfig.RunConfig{PromptText: "INLINE"}
	got2, err := AssemblePrompt(cfg2, "", "m")
	if err != nil || !strings.HasPrefix(got2, "INLINE\n\n") {
		t.Fatalf("inline prompt: %q err %v", got2, err)
	}
}

func TestWorkerEnvStripsPrivileged(t *testing.T) {
	t.Setenv("APP_PRIVATE_KEY", "secret")
	t.Setenv("APP_ID", "1")
	t.Setenv("CUSTOM_SECRET", "x")
	t.Setenv("KEEP_ME", "y")
	env := workerEnv(runconfig.RunConfig{Worker: runconfig.Worker{StripEnv: []string{"CUSTOM_SECRET"}}})
	joined := "\n" + strings.Join(env, "\n") + "\n"
	for _, banned := range []string{"\nAPP_PRIVATE_KEY=", "\nAPP_ID=", "\nCUSTOM_SECRET="} {
		if strings.Contains(joined, banned) {
			t.Fatalf("env leaked %s", banned)
		}
	}
	if !strings.Contains(joined, "\nKEEP_ME=y\n") {
		t.Fatal("unrelated env must pass through")
	}
}

func TestSupervisorCheck(t *testing.T) {
	t.Setenv("APP_PRIVATE_KEY", "")
	os.Unsetenv("APP_PRIVATE_KEY")
	if err := supervisorCheck(runconfig.RunConfig{}); err != nil {
		t.Fatalf("no key, no worker: %v", err)
	}
	t.Setenv("APP_PRIVATE_KEY", "secret")
	if err := supervisorCheck(runconfig.RunConfig{}); err == nil {
		t.Fatal("holding the signing key without a worker user must refuse to run")
	}
	if err := supervisorCheck(runconfig.RunConfig{Worker: runconfig.Worker{User: "dev"}}); err != nil {
		t.Fatalf("supervisor with worker user: %v", err)
	}
}

// stubBackend puts a fake backend CLI on PATH that records its argv and env,
// and emits a canned claude-style JSON result.
func stubBackend(t *testing.T, name, script string) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return dir
}

func TestInvokeBackendClaude(t *testing.T) {
	dir := stubBackend(t, "claude", `
printf '%s\n' "$@" > "$STUB_DIR/args.txt"
env > "$STUB_DIR/env.txt"
printf '{"result":"the answer","is_error":false}'
`)
	t.Setenv("STUB_DIR", dir)
	t.Setenv("APP_PRIVATE_KEY", "supersecret")
	cfg := runconfig.RunConfig{
		Backend: "claude", Model: "claude-fable-5", TimeoutSeconds: 30,
	}
	res := invokeBackend(cfg, "PROMPT", ".")
	if res.IsError || res.Result != "the answer" {
		t.Fatalf("result %+v", res)
	}
	args, _ := os.ReadFile(filepath.Join(dir, "args.txt"))
	for _, want := range []string{"-p\nPROMPT\n", "--output-format\njson\n", "--dangerously-skip-permissions", "--model\nclaude-fable-5"} {
		if !strings.Contains(string(args), want) {
			t.Fatalf("args missing %q:\n%s", want, args)
		}
	}
	envOut, _ := os.ReadFile(filepath.Join(dir, "env.txt"))
	if strings.Contains(string(envOut), "APP_PRIVATE_KEY=") {
		t.Fatal("APP_PRIVATE_KEY leaked into the agent env")
	}
}

func TestInvokeBackendIgnoresDisallowedModel(t *testing.T) {
	dir := stubBackend(t, "claude", `
printf '%s\n' "$@" > "$STUB_DIR/args.txt"
printf '{"result":"ok","is_error":false}'
`)
	t.Setenv("STUB_DIR", dir)
	cfg := runconfig.RunConfig{Backend: "claude", Model: "$(rm_-rf)", TimeoutSeconds: 30}
	res := invokeBackend(cfg, "P", ".")
	if res.IsError {
		t.Fatalf("result %+v", res)
	}
	args, _ := os.ReadFile(filepath.Join(dir, "args.txt"))
	if strings.Contains(string(args), "--model") {
		t.Fatalf("disallowed model reached the CLI:\n%s", args)
	}
}

func TestInvokeBackendTimeout(t *testing.T) {
	stubBackend(t, "claude", "sleep 5\nprintf '{\"result\":\"late\",\"is_error\":false}'")
	cfg := runconfig.RunConfig{Backend: "claude", TimeoutSeconds: 1}
	res := invokeBackend(cfg, "P", ".")
	if !res.IsError || !strings.Contains(res.Result, "timeout") {
		t.Fatalf("expected timeout error, got %+v", res)
	}
}

func TestInvokeBackendCodexNormalization(t *testing.T) {
	// The stub writes the final message to the --output-last-message path
	// (argument following the flag) like codex exec does.
	dir := stubBackend(t, "codex", `
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--output-last-message" ]; then out="$a"; fi
  prev="$a"
done
printf '%s\n' "$@" > "$STUB_DIR/args.txt"
printf 'final codex answer' > "$out"
`)
	t.Setenv("STUB_DIR", dir)
	cfg := runconfig.RunConfig{Backend: "codex", Model: "gpt-5.6-sol", TimeoutSeconds: 30}
	res := invokeBackend(cfg, "P", ".")
	if res.IsError || res.Result != "final codex answer" {
		t.Fatalf("result %+v", res)
	}
	args, _ := os.ReadFile(filepath.Join(dir, "args.txt"))
	if !strings.Contains(string(args), "-c\nmodel=\"gpt-5.6-sol\"\n") {
		t.Fatalf("codex model override missing:\n%s", args)
	}

	// Empty final message = error, mirroring normalize-codex-result.js.
	stubBackend(t, "codex", "exit 0")
	res = invokeBackend(cfg, "P", ".")
	if !res.IsError {
		t.Fatalf("empty codex output must be an error, got %+v", res)
	}
}

func TestRunEndToEndWithMemoryAndFallback(t *testing.T) {
	stubBackend(t, "claude", `printf '{"result":"fallback me","is_error":false}'`)
	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "convo.md"), []byte("prior\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// git repo so Persist's commit works (no remote: adopted, commit-only).
	for _, args := range [][]string{{"init", "-q"}, {"add", "convo.md"}} {
		if out, err := gitCmd(ws, args...); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	gitCmd(ws, "config", "user.name", "t")
	gitCmd(ws, "config", "user.email", "t@t")
	gitCmd(ws, "commit", "-q", "-m", "init")

	sentinel := filepath.Join(t.TempDir(), "sent")
	cfg := runconfig.RunConfig{
		Agent: "telegram", Backend: "claude", TimeoutSeconds: 30,
		PromptText: "INSTR",
		Memory:     runconfig.MemorySpec{Kind: "chat", Key: "telegram:1", Dir: ws, File: "convo.md"},
		// No TG_BOT_TOKEN in env: the fallback send will fail and must only warn.
		Callback:     runconfig.Callback{Type: "telegram", ChatID: "1", ReplyToMessageID: "2"},
		SentSentinel: sentinel,
	}
	os.Unsetenv("APP_PRIVATE_KEY")
	res, err := Run(cfg, "hi")
	if err != nil {
		t.Fatal(err)
	}
	if res.IsError || res.Result != "fallback me" {
		t.Fatalf("result %+v", res)
	}
	raw, err := os.ReadFile(filepath.Join(ws, "result.json"))
	if err != nil {
		t.Fatal(err)
	}
	var persisted Result
	if err := json.Unmarshal(raw, &persisted); err != nil || persisted.Result != "fallback me" {
		t.Fatalf("result.json %s err %v", raw, err)
	}
	// Workspace adopted: still there.
	if _, err := os.Stat(filepath.Join(ws, "convo.md")); err != nil {
		t.Fatal("adopted workspace was deleted")
	}
}

func gitCmd(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	return string(out), err
}
