// Package backend runs a persistent backend conversation: the same Codex
// thread or Claude conversation resumed turn after turn in a stable working
// directory, with every backend event streamed to the caller.
//
// It intentionally duplicates (rather than refactors) pieces of
// internal/runner: the one-shot Actions path stays untouched, per the v1
// duplication-over-extraction decision in issue #377.
package backend

import (
	"bufio"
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
)

// Result is one turn's normalized outcome. Failure carries the explicit
// infrastructure-level detail (exit status, spawn error, timeout) when
// IsError is true and the backend itself did not produce a usable error text.
type Result struct {
	Result   string `json:"result"`
	IsError  bool   `json:"is_error"`
	Failure  string `json:"failure,omitempty"`
	ResumeID string `json:"resume_id,omitempty"`
}

// modelAllowlist mirrors scripts/build-model-flag.js.
var modelAllowlist = regexp.MustCompile(`^[a-zA-Z0-9._-]+$`)

// Conversation is a persistent backend conversation. EnvFn is called per turn
// so the supervisor can hand the worker a freshly renewed scoped token; an
// EnvFn error (e.g. a failed token renewal) fails the turn before the backend
// process is spawned — fail closed, never run on stale or ambient credentials.
type Conversation struct {
	Backend    string // claude | codex | agy
	Model      string
	Workdir    string
	EnvFn      func() ([]string, error) // full env for the backend process (already privilege-stripped)
	WorkerUser string                   // run the backend as this unprivileged user when set
	SystemNote string                   // appended system prompt (claude only)

	resumeID string
}

// ResumeID is the captured Claude session id / Codex thread id, "" until the
// first successful turn.
func (c *Conversation) ResumeID() string { return c.resumeID }

// SetResumeID preloads a conversation id (e.g. restored from a state dir).
func (c *Conversation) SetResumeID(id string) { c.resumeID = id }

var resumeIDRe = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)

// Run executes one turn. The context carries both the per-turn timeout and
// interruption; the backend process and all its descendants are killed when
// it ends. Each backend stdout event line is handed to onEvent before the
// final result is returned.
func (c *Conversation) Run(ctx context.Context, prompt string, onEvent func(json.RawMessage)) Result {
	if c.resumeID != "" && !resumeIDRe.MatchString(c.resumeID) {
		return Result{IsError: true, Failure: fmt.Sprintf("refusing to resume: captured conversation id %q has an unexpected shape", c.resumeID)}
	}
	switch c.Backend {
	case "claude", "agy":
		return c.runClaude(ctx, prompt, onEvent)
	case "codex":
		return c.runCodex(ctx, prompt, onEvent)
	default:
		return Result{IsError: true, Failure: fmt.Sprintf("unknown backend %q", c.Backend)}
	}
}

func (c *Conversation) command(ctx context.Context, name string, args ...string) (*exec.Cmd, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Dir = c.Workdir
	if c.EnvFn != nil {
		env, err := c.EnvFn()
		if err != nil {
			return nil, fmt.Errorf("backend env: %w", err)
		}
		cmd.Env = env
	}
	setSysProcAttr(cmd)
	if err := dropPrivileges(cmd, c.WorkerUser); err != nil {
		return nil, err
	}
	cmd.Stderr = os.Stderr // diagnostics reach the coordinator; stdout stays pure JSON
	cmd.WaitDelay = 5 * time.Second
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		// Kill the whole process group so backend descendants die with it.
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	return cmd, nil
}

// contextFailure maps a dead context to the explicit failure text.
func contextFailure(ctx context.Context) string {
	switch ctx.Err() {
	case context.DeadlineExceeded:
		return "backend run exceeded the turn timeout"
	case context.Canceled:
		return "backend run interrupted"
	}
	return ""
}

func (c *Conversation) runClaude(ctx context.Context, prompt string, onEvent func(json.RawMessage)) Result {
	bin := c.Backend
	if bin == "agy" {
		bin = "claude" // agy rides the claude CLI, like the one-shot runner
	}
	args := []string{"-p", prompt,
		"--output-format", "stream-json",
		"--verbose", // required by the CLI for stream-json in print mode
		"--dangerously-skip-permissions"}
	if c.SystemNote != "" {
		args = append(args, "--append-system-prompt", c.SystemNote)
	}
	if c.resumeID != "" {
		args = append(args, "--resume", c.resumeID)
	}
	if m := allowedModel(c.Model); m != "" {
		args = append(args, "--model", m)
	}
	cmd, err := c.command(ctx, bin, args...)
	if err != nil {
		return Result{IsError: true, Failure: err.Error()}
	}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return Result{IsError: true, Failure: err.Error()}
	}
	if err := cmd.Start(); err != nil {
		return Result{IsError: true, Failure: fmt.Sprintf("start %s: %v", bin, err)}
	}

	// The stream's terminal event carries the normalized outcome and the
	// session id for the next turn's --resume.
	var final struct {
		Type      string `json:"type"`
		Result    string `json:"result"`
		IsError   bool   `json:"is_error"`
		SessionID string `json:"session_id"`
	}
	sawResult := false
	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 64*1024), 10*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || !strings.HasPrefix(line, "{") {
			continue
		}
		raw := json.RawMessage(line)
		if onEvent != nil {
			onEvent(raw)
		}
		var probe struct {
			Type      string `json:"type"`
			SessionID string `json:"session_id"`
		}
		if json.Unmarshal(raw, &probe) != nil {
			continue
		}
		if probe.SessionID != "" {
			c.resumeID = probe.SessionID
		}
		if probe.Type == "result" {
			if json.Unmarshal(raw, &final) == nil {
				sawResult = true
			}
		}
	}
	scanErr := sc.Err()
	runErr := cmd.Wait()

	if fail := contextFailure(ctx); fail != "" {
		return Result{IsError: true, Failure: fail, ResumeID: c.resumeID}
	}
	if !sawResult {
		detail := "backend produced no result event"
		if runErr != nil {
			detail = fmt.Sprintf("%s (exited: %v)", detail, runErr)
		}
		if scanErr != nil {
			detail = fmt.Sprintf("%s (stream: %v)", detail, scanErr)
		}
		return Result{IsError: true, Failure: detail, ResumeID: c.resumeID}
	}
	res := Result{Result: final.Result, IsError: final.IsError, ResumeID: c.resumeID}
	if runErr != nil {
		res.IsError = true
		if res.Failure == "" {
			res.Failure = fmt.Sprintf("backend exited: %v", runErr)
		}
	}
	return res
}

func (c *Conversation) runCodex(ctx context.Context, prompt string, onEvent func(json.RawMessage)) Result {
	finalFile, err := os.CreateTemp("", "codex-final-*.txt")
	if err != nil {
		return Result{IsError: true, Failure: fmt.Sprintf("create codex output file: %v", err)}
	}
	finalPath := finalFile.Name()
	finalFile.Close()
	defer os.Remove(finalPath)

	args := []string{"exec"}
	if c.resumeID != "" {
		args = append(args, "resume", c.resumeID)
	}
	args = append(args, "--dangerously-bypass-approvals-and-sandbox", "--json", "--output-last-message", finalPath)
	if m := allowedModel(c.Model); m != "" {
		args = append(args, "-c", fmt.Sprintf("model=%q", m))
	}
	args = append(args, prompt)

	cmd, err := c.command(ctx, "codex", args...)
	if err != nil {
		return Result{IsError: true, Failure: err.Error()}
	}
	if c.WorkerUser != "" {
		if err := chownToWorker(finalPath, c.WorkerUser); err != nil {
			return Result{IsError: true, Failure: err.Error()}
		}
	}

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return Result{IsError: true, Failure: err.Error()}
	}
	if err := cmd.Start(); err != nil {
		return Result{IsError: true, Failure: fmt.Sprintf("start codex: %v", err)}
	}

	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 64*1024), 10*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || !strings.HasPrefix(line, "{") {
			continue
		}
		raw := json.RawMessage(line)
		if onEvent != nil {
			onEvent(raw)
		}
		if id := codexThreadID(raw); id != "" {
			c.resumeID = id
		}
	}
	runErr := cmd.Wait()

	if fail := contextFailure(ctx); fail != "" {
		return Result{IsError: true, Failure: fail, ResumeID: c.resumeID}
	}
	final, _ := os.ReadFile(finalPath)
	res := Result{Result: string(final), ResumeID: c.resumeID}
	if runErr != nil {
		res.IsError = true
		res.Failure = fmt.Sprintf("codex exited: %v", runErr)
	} else if strings.TrimSpace(res.Result) == "" {
		// Mirrors normalize-codex-result.js: an empty final message is an error.
		res.IsError = true
		res.Failure = "codex produced an empty final message"
	}
	return res
}

// codexThreadID extracts the conversation id from a codex --json event line.
// Newer CLIs emit {"type":"thread.started","thread_id":...}; older ones wrap
// a session_configured msg. Accept both.
func codexThreadID(raw json.RawMessage) string {
	var probe struct {
		ThreadID string `json:"thread_id"`
		Msg      struct {
			Type      string `json:"type"`
			SessionID string `json:"session_id"`
		} `json:"msg"`
	}
	if json.Unmarshal(raw, &probe) != nil {
		return ""
	}
	if probe.ThreadID != "" {
		return probe.ThreadID
	}
	if probe.Msg.Type == "session_configured" {
		return probe.Msg.SessionID
	}
	return ""
}

// allowedModel returns the model to pass through, or "" for default/invalid
// (with a warning), mirroring the runner's allowlist behavior.
func allowedModel(model string) string {
	m := strings.TrimSpace(model)
	if m == "" || m == "default" {
		return ""
	}
	if !modelAllowlist.MatchString(m) {
		fmt.Fprintf(os.Stderr, "warning: ignoring model %q — must match %s; proceeding with the CLI's default model\n", m, modelAllowlist)
		return ""
	}
	return m
}

// dropPrivileges mirrors runner.dropPrivileges (duplicated, see package doc):
// run the backend as the named unprivileged user when the coordinator is
// root; refuse uid 0 and refuse sharing the supervisor's uid while it holds
// the signing key.
func dropPrivileges(cmd *exec.Cmd, username string) error {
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
	var kept []string
	for _, kv := range cmd.Env {
		name, _, _ := strings.Cut(kv, "=")
		if name != "HOME" && name != "USER" && name != "LOGNAME" {
			kept = append(kept, kv)
		}
	}
	cmd.Env = append(kept, "HOME="+u.HomeDir, "USER="+u.Username, "LOGNAME="+u.Username)
	return nil
}

// ChownTreeToWorker hands a directory tree to the worker user (persistent
// credential storage must be writable by the CLIs running as the worker).
// A non-root coordinator leaves ownership alone.
func ChownTreeToWorker(root, username string) error {
	if os.Getuid() != 0 {
		return nil
	}
	u, err := user.Lookup(username)
	if err != nil {
		return fmt.Errorf("worker user %q: %w", username, err)
	}
	uid, err1 := strconv.Atoi(u.Uid)
	gid, err2 := strconv.Atoi(u.Gid)
	if err1 != nil || err2 != nil {
		return fmt.Errorf("worker user %q: bad uid/gid", username)
	}
	return filepath.WalkDir(root, func(path string, _ os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		// Lchown: a worker-planted symlink must not hand its target over.
		return os.Lchown(path, uid, gid)
	})
}

func chownToWorker(path, username string) error {
	u, err := user.Lookup(username)
	if err != nil {
		return fmt.Errorf("worker user %q: %w", username, err)
	}
	uid, err1 := strconv.Atoi(u.Uid)
	gid, err2 := strconv.Atoi(u.Gid)
	if err1 != nil || err2 != nil {
		return fmt.Errorf("worker user %q: bad uid/gid", username)
	}
	if os.Getuid() != 0 {
		return nil // same-user case: the file is already ours
	}
	if err := os.Chown(path, uid, gid); err != nil {
		return fmt.Errorf("chown %s: %w", path, err)
	}
	return nil
}
