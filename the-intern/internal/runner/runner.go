// Package runner executes one agent session from a resolved RunConfig:
// assemble the prompt, invoke the backend CLI under the configured timeout,
// normalize the result, deliver the fallback reply, persist memory.
package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/memory"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/runconfig"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/telegram"
)

// privilegedEnv must never reach the agent process, whatever the config says.
// If the coordinator holds the app's signing key it is a supervisor: the agent
// only ever sees minted scoped tokens (issue #377 security requirement).
var privilegedEnv = []string{"APP_PRIVATE_KEY", "APP_ID", "WEBHOOK_SECRET", "DATA_REPO_PAT"}

// Result is the normalized agent outcome ({result, is_error}), the same shape
// claude --output-format json produces and dispatcher.yml's
// normalize-codex-result.js wraps codex output into.
type Result struct {
	Result  string `json:"result"`
	IsError bool   `json:"is_error"`
}

// modelAllowlist mirrors scripts/build-model-flag.js: anything else is ignored
// (with a warning) rather than reaching the CLI invocation.
var modelAllowlist = regexp.MustCompile(`^[a-zA-Z0-9._-]+$`)

const oneShotNote = "This is a one-shot headless run: no later turn will ever re-invoke you. " +
	"Any background or async tool result you need must be polled to completion within this same turn, " +
	"or it and the original request are permanently lost."

const disallowedTools = "Monitor,ScheduleWakeup,CronCreate,CronList,CronDelete"

// AssemblePrompt mirrors the inline prompt assembly in telegram-session.yml:
// instructions (+ appended snippets), shared style, bounded prior-context, and
// the new message.
func AssemblePrompt(cfg runconfig.RunConfig, convo, message string) (string, error) {
	instructions := cfg.PromptText
	if cfg.Prompt.LocalPath != "" {
		raw, err := os.ReadFile(cfg.Prompt.LocalPath)
		if err != nil {
			return "", fmt.Errorf("prompt file: %w", err)
		}
		instructions = string(raw)
	}
	for _, snippet := range cfg.PromptAppend {
		instructions += "\n\n" + snippet
	}
	style := ""
	if cfg.StyleFile != "" {
		raw, err := os.ReadFile(cfg.StyleFile)
		if err != nil && !os.IsNotExist(err) {
			return "", fmt.Errorf("style file: %w", err)
		}
		style = string(raw)
	}
	return fmt.Sprintf("%s\n\n%s\n\nPrior Conversation Summary (from convo.md):\n%s\n\nNew Telegram Message:\n%s",
		instructions, style, convo, message), nil
}

// Run executes the full flow. Returns the normalized result; error means an
// infrastructure failure (the agent's own failure is Result.IsError).
func Run(cfg runconfig.RunConfig, message string) (Result, error) {
	if err := supervisorCheck(cfg); err != nil {
		return Result{}, err
	}

	mem, err := memory.Open(cfg.Memory)
	if err != nil {
		return Result{}, err
	}
	convo, err := mem.Context()
	if err != nil {
		return Result{}, err
	}
	prompt, err := AssemblePrompt(cfg, convo, message)
	if err != nil {
		return Result{}, err
	}

	workdir := mem.Dir()
	if workdir == "" {
		workdir = "."
	}

	sentinel := effectiveSentinel(cfg)
	// Reset the sent sentinel so the fallback check below only trusts a send
	// made by this run (issue #201 semantics).
	_ = os.Remove(sentinel)

	res := invokeBackend(cfg, prompt, workdir)

	// Persist the normalized result for post-mortems, like the workflow's
	// result.json.
	if raw, err := json.MarshalIndent(res, "", "  "); err == nil {
		_ = os.WriteFile(filepath.Join(workdir, "result.json"), raw, 0o644)
	}

	// Fallback delivery: the session was expected to send its own replies; if
	// nothing was sent at all and it produced a clean answer, deliver that.
	if cfg.Callback.Type == "telegram" && cfg.Callback.ChatID != "" {
		if _, err := os.Stat(sentinel); os.IsNotExist(err) && !res.IsError && strings.TrimSpace(res.Result) != "" {
			fmt.Fprintln(os.Stderr, "warning: no Telegram send detected during the session; sending its final answer as a fallback")
			client := telegram.NewClient(os.Getenv("TG_BOT_TOKEN"))
			client.Sentinel = sentinel
			if err := client.Send(cfg.Callback.ChatID, cfg.Callback.ReplyToMessageID, res.Result); err != nil {
				fmt.Fprintf(os.Stderr, "warning: fallback Telegram send failed: %v\n", err)
			}
		}
	}

	if err := mem.Persist(fmt.Sprintf("%s: update %s %s", cfg.Agent, cfg.Memory.File, time.Now().UTC().Format(time.RFC3339))); err != nil {
		return res, fmt.Errorf("persist memory: %w", err)
	}
	return res, nil
}

// supervisorCheck enforces the privilege rule: holding APP_PRIVATE_KEY is
// only legal when a worker user is configured to run the agent unprivileged.
func supervisorCheck(cfg runconfig.RunConfig) error {
	if os.Getenv("APP_PRIVATE_KEY") == "" {
		return nil
	}
	if cfg.Worker.User == "" {
		return fmt.Errorf("APP_PRIVATE_KEY is present but no worker.user is configured: " +
			"the coordinator must run the agent as an unprivileged worker (it is stripped from the agent env regardless, " +
			"but a supervisor holding the signing key may not share a uid with agent-executed code)")
	}
	return nil
}

func invokeBackend(cfg runconfig.RunConfig, prompt, workdir string) Result {
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(cfg.TimeoutSeconds)*time.Second)
	defer cancel()

	var cmd *exec.Cmd
	finalPath := ""
	switch cfg.Backend {
	case "codex":
		// codex has no --output-format json; it writes the final message to a
		// file, wrapped below into the same {result, is_error} shape.
		f, err := os.CreateTemp("", "codex-final-*.txt")
		if err != nil {
			return Result{Result: fmt.Sprintf("failed to create codex output file: %v", err), IsError: true}
		}
		finalPath = f.Name()
		f.Close()
		defer os.Remove(finalPath)
		args := []string{"exec", "--dangerously-bypass-approvals-and-sandbox", "--json", "--output-last-message", finalPath}
		if flag := codexModelArg(cfg.Model); flag != "" {
			args = append(args, "-c", flag)
		}
		args = append(args, prompt)
		cmd = exec.CommandContext(ctx, "codex", args...)
	case "claude", "agy":
		bin := cfg.Backend
		if bin == "agy" {
			bin = "claude" // agy rides the claude CLI in the existing flow's container
		}
		args := []string{"-p", prompt,
			"--append-system-prompt", oneShotNote,
			"--disallowedTools", disallowedTools,
			"--output-format", "json",
			"--dangerously-skip-permissions"}
		if cfg.Model != "" && cfg.Model != "default" {
			if modelAllowlist.MatchString(cfg.Model) {
				args = append(args, "--model", cfg.Model)
			} else {
				fmt.Fprintf(os.Stderr, "warning: ignoring model %q — must match %s; proceeding with the CLI's default model\n", cfg.Model, modelAllowlist)
			}
		}
		cmd = exec.CommandContext(ctx, bin, args...)
	default:
		return Result{Result: fmt.Sprintf("unknown backend %q", cfg.Backend), IsError: true}
	}

	cmd.Dir = workdir
	cmd.Env = workerEnv(cfg)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := dropPrivileges(cmd, cfg.Worker.User, finalPath); err != nil {
		return Result{Result: err.Error(), IsError: true}
	}

	cmd.Stderr = os.Stderr // diagnostics reach the coordinator; stdout stays pure JSON
	cmd.WaitDelay = 5 * time.Second
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) // whole process group
	}
	out, runErr := cmd.Output()
	if ctx.Err() == context.DeadlineExceeded {
		return Result{Result: fmt.Sprintf("agent run exceeded the configured timeout of %ds", cfg.TimeoutSeconds), IsError: true}
	}

	if cfg.Backend == "codex" {
		final, _ := os.ReadFile(finalPath)
		return Result{
			Result:  string(final),
			IsError: runErr != nil || strings.TrimSpace(string(final)) == "",
		}
	}
	var res Result
	if err := json.Unmarshal(out, &res); err != nil {
		msg := strings.TrimSpace(string(out))
		if runErr != nil {
			msg = fmt.Sprintf("%s (agent exited: %v)", msg, runErr)
		}
		return Result{Result: msg, IsError: true}
	}
	if runErr != nil {
		res.IsError = true
	}
	return res
}

// codexModelArg returns the `-c model="…"` TOML override, or "" when the
// model is default/invalid (mirroring buildCodexModelFlag's allowlist; no
// shell is involved here, so the value is passed as a real argument).
func codexModelArg(model string) string {
	m := strings.TrimSpace(model)
	if m == "" || m == "default" {
		return ""
	}
	if !modelAllowlist.MatchString(m) {
		fmt.Fprintf(os.Stderr, "warning: ignoring model %q — must match %s; proceeding with the default codex model\n", m, modelAllowlist)
		return ""
	}
	return fmt.Sprintf("model=%q", m)
}

// workerEnv is the coordinator env minus everything privileged: the built-in
// denylist plus whatever the config adds. The agent step only ever sees the
// minted scoped tokens handed through on purpose.
func workerEnv(cfg runconfig.RunConfig) []string {
	deny := map[string]bool{}
	for _, k := range privilegedEnv {
		deny[k] = true
	}
	for _, k := range cfg.Worker.StripEnv {
		deny[k] = true
	}
	// Resolved callback settings override anything inherited.
	override := map[string]string{
		"CHAT_ID":                     cfg.Callback.ChatID,
		"REPLY_TO_MESSAGE_ID":         cfg.Callback.ReplyToMessageID,
		"TELEGRAM_SENT_SENTINEL_PATH": effectiveSentinel(cfg),
	}
	var env []string
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if _, ok := override[name]; !deny[name] && !ok {
			env = append(env, kv)
		}
	}
	for k, v := range override {
		env = append(env, k+"="+v)
	}
	return env
}

// dropPrivileges runs the agent as the named unprivileged user when the
// coordinator is root. A non-root coordinator with a worker user configured
// is a config error only if the users differ — it cannot switch uids.
func dropPrivileges(cmd *exec.Cmd, username, finalPath string) error {
	if username == "" {
		return nil
	}
	u, err := user.Lookup(username)
	if err != nil {
		return fmt.Errorf("worker user %q: %w", username, err)
	}
	if u.Uid == "0" {
		return fmt.Errorf("worker user %q resolves to uid 0", username)
	}
	if os.Getenv("APP_PRIVATE_KEY") != "" && u.Uid == strconv.Itoa(os.Getuid()) {
		return fmt.Errorf("worker user %q shares the supervisor's uid", username)
	}
	if os.Getuid() != 0 {
		if cur, err := user.Current(); err == nil && cur.Uid == u.Uid {
			return nil
		}
		return fmt.Errorf("worker user %q configured but coordinator is not root and cannot switch to it", username)
	}
	uid, err := strconv.Atoi(u.Uid)
	if err != nil {
		return fmt.Errorf("worker user %q: bad uid: %w", username, err)
	}
	gid, err := strconv.Atoi(u.Gid)
	if err != nil {
		return fmt.Errorf("worker user %q: bad gid: %w", username, err)
	}
	cmd.SysProcAttr.Credential = &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}
	if finalPath != "" {
		// The worker must be able to write the codex output file.
		if err := os.Chown(finalPath, uid, gid); err != nil {
			return fmt.Errorf("chown %s: %w", finalPath, err)
		}
	}
	env := cmd.Env
	var kept []string
	for _, kv := range env {
		name, _, _ := strings.Cut(kv, "=")
		if name != "HOME" && name != "USER" && name != "LOGNAME" {
			kept = append(kept, kv)
		}
	}
	cmd.Env = append(kept, "HOME="+u.HomeDir, "USER="+u.Username, "LOGNAME="+u.Username)
	return nil
}

func effectiveSentinel(cfg runconfig.RunConfig) string {
	if cfg.SentSentinel != "" {
		return cfg.SentSentinel
	}
	return telegram.DefaultSentinel
}
