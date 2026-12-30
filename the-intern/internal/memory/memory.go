// Package memory is the keyed conversation-continuity interface: the run
// opens the memory for its key, gets prior context for the prompt, and
// persists whatever the agent wrote back. convo.md on a git branch (the
// Telegram flow's store) is the first implementation; `none` is the null one.
package memory

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/runconfig"
)

// Memory is keyed conversation state.
type Memory interface {
	// Key identifies the conversation (e.g. telegram:<chat_id>).
	Key() string
	// Dir is the workspace directory the agent runs in ("" = caller's choice).
	Dir() string
	// Context returns prior-context text for the prompt, already bounded.
	Context() (string, error)
	// Persist writes the agent's updates back to the store. Never deletes the
	// workspace — an adopted directory outlives the run by contract.
	Persist(commitMsg string) error
}

// promptContextBytes mirrors MAX_CONVO_BYTES in telegram-session.yml: the
// prompt gets at most the last 20 KiB of convo.md, cut on a line boundary;
// the full file on disk is what gets persisted.
const promptContextBytes = 20 * 1024

// Open returns the Memory for a spec. Chat memory clones the branch when the
// directory does not exist yet; an existing directory is adopted as-is
// (Adopt), and is never deleted on close either way.
func Open(spec runconfig.MemorySpec) (Memory, error) {
	switch spec.Kind {
	case "", "none":
		return none{}, nil
	case "chat":
		return openConvo(spec)
	default:
		return nil, fmt.Errorf("memory kind %q not implemented", spec.Kind)
	}
}

type none struct{}

func (none) Key() string              { return "none" }
func (none) Dir() string              { return "" }
func (none) Context() (string, error) { return "", nil }
func (none) Persist(string) error     { return nil }

// convo is convo.md on a git branch (e.g. the-intern-data's `telegram`).
type convo struct {
	spec    runconfig.MemorySpec
	adopted bool
}

func openConvo(spec runconfig.MemorySpec) (Memory, error) {
	if spec.Dir == "" {
		return nil, fmt.Errorf("chat memory needs a dir")
	}
	if spec.File == "" {
		spec.File = "convo.md"
	}
	if st, err := os.Stat(spec.Dir); err == nil && st.IsDir() {
		// Adopt the existing workspace: use it in place, never delete it.
		if spec.Branch != "" {
			out, err := git(spec.Dir, "rev-parse", "--abbrev-ref", "HEAD")
			if err == nil && strings.TrimSpace(out) != spec.Branch {
				return nil, fmt.Errorf("adopted checkout %s is on branch %q, expected %q", spec.Dir, strings.TrimSpace(out), spec.Branch)
			}
		}
		return &convo{spec: spec, adopted: true}, nil
	}
	if !spec.Adopt {
		if spec.Remote == "" || spec.Branch == "" {
			return nil, fmt.Errorf("chat memory needs remote+branch to clone (dir %s does not exist)", spec.Dir)
		}
		if out, err := git("", "clone", "--branch", spec.Branch, "--single-branch", spec.Remote, spec.Dir); err != nil {
			return nil, fmt.Errorf("clone %s@%s: %v: %s", spec.Remote, spec.Branch, err, out)
		}
		return &convo{spec: spec}, nil
	}
	return nil, fmt.Errorf("adopt-only chat memory, but dir %s does not exist", spec.Dir)
}

func (c *convo) Key() string { return c.spec.Key }
func (c *convo) Dir() string { return c.spec.Dir }

func (c *convo) Context() (string, error) {
	raw, err := os.ReadFile(filepath.Join(c.spec.Dir, c.spec.File))
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	return truncateForPrompt(raw), nil
}

// truncateForPrompt keeps the last promptContextBytes on a line boundary —
// same algorithm as the inline node in telegram-session.yml.
func truncateForPrompt(buf []byte) string {
	if len(buf) <= promptContextBytes {
		return string(buf)
	}
	start := len(buf) - promptContextBytes
	if start > 0 && buf[start-1] != '\n' {
		if i := bytes.IndexByte(buf[start:], '\n'); i >= 0 {
			start += i + 1
		} else {
			start = len(buf)
		}
	}
	return string(buf[start:])
}

// Persist commits the memory file and pushes with the same
// fetch-rebase-and-retry loop as the workflow's push step (5 attempts). The
// workspace directory is left in place regardless of outcome.
func (c *convo) Persist(commitMsg string) error {
	dir := c.spec.Dir
	if out, err := git(dir, "add", c.spec.File); err != nil {
		return fmt.Errorf("git add: %v: %s", err, out)
	}
	// A clean index only skips the commit: a previous run may have committed
	// locally and failed to push, so fall through to publication.
	if _, err := git(dir, "diff", "--cached", "--quiet"); err != nil {
		if out, err := git(dir, "commit", "-m", commitMsg); err != nil {
			return fmt.Errorf("git commit: %v: %s", err, out)
		}
	}
	if c.spec.Remote == "" && c.adopted {
		// Adopted workspace with no remote configured in the spec: committing
		// locally is the contract; pushing is the adopter's business.
		return nil
	}
	branch := c.spec.Branch
	if branch == "" {
		return fmt.Errorf("chat memory needs a branch to push to")
	}
	var lastOut string
	for attempt := 1; attempt <= 5; attempt++ {
		out, err := git(dir, "push", "origin", branch)
		if err == nil {
			return nil
		}
		lastOut = out
		fmt.Fprintf(os.Stderr, "warning: push rejected (attempt %d/5); fetching and rebasing before retry\n", attempt)
		if out, err := git(dir, "fetch", "origin", branch); err != nil {
			return fmt.Errorf("git fetch during push retry: %v: %s", err, out)
		}
		if out, err := git(dir, "rebase", "origin/"+branch); err != nil {
			return fmt.Errorf("git rebase during push retry: %v: %s", err, out)
		}
	}
	return fmt.Errorf("failed to push %s after retries: %s", branch, lastOut)
}

func git(dir string, args ...string) (string, error) {
	// Post-agent git must not run worker-planted hooks or config-driven
	// executables, and must not see privileged credentials.
	safe := []string{}
	if dir != "" {
		// The workspace is deliberately owned by the unprivileged worker; the
		// supervisor's own git commands must still work in it (the dubious-
		// ownership check would otherwise refuse). Hooks/fsmonitor/ssh/pager
		// are pinned right below, which is what that check exists to protect.
		if abs, err := filepath.Abs(dir); err == nil {
			safe = []string{"-c", "safe.directory=" + abs}
		}
	}
	args = append(append(safe, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
		"-c", "core.sshCommand=ssh", "-c", "core.pager=cat"), args...)
	cmd := exec.Command("git", args...)
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		switch name {
		case "APP_PRIVATE_KEY", "APP_ID", "WEBHOOK_SECRET", "GIT_SSH_COMMAND", "GIT_EXTERNAL_DIFF", "GIT_ASKPASS":
		default:
			cmd.Env = append(cmd.Env, kv)
		}
	}
	if dir != "" {
		cmd.Dir = dir
	}
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	err := cmd.Run()
	return out.String(), err
}
