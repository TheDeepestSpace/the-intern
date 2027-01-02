// Package memory is the keyed conversation-continuity interface: the run
// opens the memory for its key, gets prior context for the prompt, and
// persists whatever the agent wrote back. convo.md on a git branch (the
// Telegram flow's store) is the first implementation; `none` is the null one.
package memory

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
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
	// owner is set when a root supervisor persists a workspace that belongs
	// to an unprivileged worker: the checkout is hardened before root git
	// touches it and handed back to the worker after every Persist.
	owner *owner
}

type owner struct{ uid, gid int }

// OpenForWorker is Open for a supervisor whose memory workspace is written by
// workerUser. When the supervisor is root and the worker is someone else,
// Persist stops trusting the worker-writable .git/config and restores the
// worker's ownership of the whole workspace after every attempt, so a
// checkpoint (successful or not) never leaves root-owned files behind.
func OpenForWorker(spec runconfig.MemorySpec, workerUser string) (Memory, error) {
	m, err := Open(spec)
	if err != nil || workerUser == "" || os.Getuid() != 0 {
		return m, err
	}
	c, ok := m.(*convo)
	if !ok {
		return m, nil
	}
	u, err := user.Lookup(workerUser)
	if err != nil {
		return nil, fmt.Errorf("worker user %q: %w", workerUser, err)
	}
	uid, err1 := strconv.Atoi(u.Uid)
	gid, err2 := strconv.Atoi(u.Gid)
	if err1 != nil || err2 != nil {
		return nil, fmt.Errorf("worker user %q: bad uid/gid", workerUser)
	}
	if uid != 0 {
		c.owner = &owner{uid: uid, gid: gid}
	}
	return c, nil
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
// memory file merges with git's union driver, so a concurrent writer's lines
// and ours are both kept instead of conflicting. A failed sync never leaves a
// rebase in progress: it is aborted and the local commit retried next time.
// The workspace directory is left in place regardless of outcome.
func (c *convo) Persist(commitMsg string) (err error) {
	dir := c.spec.Dir
	if c.owner != nil {
		defer func() {
			if cerr := chownTree(dir, *c.owner); cerr != nil {
				err = errors.Join(err, fmt.Errorf("restore worker ownership of %s: %w", dir, cerr))
			}
		}()
		if err := hardenCheckout(dir, c.spec.Remote); err != nil {
			return fmt.Errorf("harden memory checkout: %w", err)
		}
	}
	if err := c.pinMergeAttributes(); err != nil {
		return fmt.Errorf("pin merge attributes: %w", err)
	}
	if err := c.recoverInterruptedSync(); err != nil {
		return err
	}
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
	// Push and fetch the configured remote URL, not whatever the
	// worker-writable checkout calls origin.
	ref := "refs/heads/" + branch
	var lastOut string
	for attempt := 1; attempt <= 5; attempt++ {
		out, err := git(dir, "push", c.spec.Remote, ref+":"+ref)
		if err == nil {
			return nil
		}
		lastOut = out
		fmt.Fprintf(os.Stderr, "warning: push rejected (attempt %d/5); fetching and rebasing before retry\n", attempt)
		if out, err := git(dir, "fetch", c.spec.Remote, "+"+ref+":refs/remotes/origin/"+branch); err != nil {
			return fmt.Errorf("git fetch during push retry: %v: %s", err, out)
		}
		if out, err := git(dir, "rebase", "origin/"+branch); err != nil {
			rerr := fmt.Errorf("git rebase during push retry: %v: %s", err, out)
			if aout, aerr := git(dir, "rebase", "--abort"); aerr != nil {
				rerr = errors.Join(rerr, fmt.Errorf("git rebase --abort: %v: %s", aerr, aout))
			}
			return rerr
		}
	}
	return fmt.Errorf("failed to push %s after retries: %s", branch, lastOut)
}

// gitDir is the checkout's .git directory; gitfile indirection is refused so
// the supervisor only ever writes inside the workspace it was given.
func gitDir(dir string) (string, error) {
	gd := filepath.Join(dir, ".git")
	st, err := os.Lstat(gd)
	if err != nil {
		return "", err
	}
	if !st.IsDir() {
		return "", fmt.Errorf("%s is not a directory", gd)
	}
	return gd, nil
}

// pinMergeAttributes makes the memory file merge with git's built-in union
// driver. .git/info/attributes outranks any worker-planted .gitattributes.
func (c *convo) pinMergeAttributes() error {
	gd, err := gitDir(c.spec.Dir)
	if err != nil {
		return err
	}
	pattern := "/" + filepath.ToSlash(c.spec.File)
	if strings.ContainsAny(pattern, " \t\"\\") {
		pattern = strconv.Quote(pattern)
	}
	info := filepath.Join(gd, "info")
	if st, err := os.Lstat(info); err == nil && !st.IsDir() {
		if err := os.Remove(info); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(info, 0o755); err != nil {
		return err
	}
	return replaceFile(filepath.Join(info, "attributes"), []byte(pattern+" merge=union\n"))
}

// recoverInterruptedSync cleans up after an older binary (or a crash) that
// left a rebase or merge in progress: the memory file as the agent last
// wrote it is kept, conflict markers stripped (union semantics: both sides
// stay), and the operation aborted so the normal commit/push can proceed.
// Markers in the memory file are stripped even with nothing in progress, so
// they are never committed.
func (c *convo) recoverInterruptedSync() error {
	dir := c.spec.Dir
	gd, err := gitDir(dir)
	if err != nil {
		return err
	}
	path := filepath.Join(dir, c.spec.File)
	saved, haveFile, err := readRegular(path)
	if err != nil {
		return err
	}
	var abort []string
	switch {
	case exists(filepath.Join(gd, "rebase-merge")), exists(filepath.Join(gd, "rebase-apply")):
		abort = []string{"rebase", "--abort"}
	case exists(filepath.Join(gd, "MERGE_HEAD")):
		abort = []string{"merge", "--abort"}
	}
	if abort != nil {
		fmt.Fprintf(os.Stderr, "warning: memory checkout %s had an interrupted %s; aborting it and keeping %s as last written\n", dir, abort[0], c.spec.File)
		if out, err := git(dir, abort...); err != nil {
			if rout, rerr := git(dir, "reset", "--merge"); rerr != nil {
				return fmt.Errorf("git %s: %v: %s; git reset --merge: %v: %s", strings.Join(abort, " "), err, out, rerr, rout)
			}
		}
	}
	if !haveFile {
		return nil
	}
	clean, changed := stripConflictMarkers(saved)
	if !changed && abort == nil {
		return nil
	}
	if changed {
		fmt.Fprintf(os.Stderr, "warning: stripped conflict markers from %s (both sides kept)\n", path)
	}
	return replaceFile(path, clean)
}

// stripConflictMarkers resolves conflict hunks the way merge=union does:
// both sides' lines are kept, the base section (diff3 style) and the marker
// lines are dropped. "=======" outside a hunk is content (a setext heading).
func stripConflictMarkers(buf []byte) ([]byte, bool) {
	isMarker := func(line, m string) bool {
		return line == m || strings.HasPrefix(line, m+" ")
	}
	var out bytes.Buffer
	changed := false
	inHunk, inBase := false, false
	for _, raw := range bytes.SplitAfter(buf, []byte("\n")) {
		if len(raw) == 0 {
			continue
		}
		line := strings.TrimRight(string(raw), "\r\n")
		switch {
		case isMarker(line, "<<<<<<<"):
			inHunk, inBase, changed = true, false, true
			continue
		case inHunk && isMarker(line, "|||||||"):
			inBase = true
			continue
		case inHunk && line == "=======":
			inBase = false
			continue
		case inHunk && isMarker(line, ">>>>>>>"):
			inHunk, inBase = false, false
			continue
		case inBase:
			continue
		}
		out.Write(raw)
	}
	if !changed {
		return buf, false
	}
	return out.Bytes(), true
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// readRegular reads path only if it is a regular, singly-linked file: a root
// supervisor must not follow a worker-planted symlink or hardlink.
func readRegular(path string) ([]byte, bool, error) {
	st, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if !st.Mode().IsRegular() {
		return nil, false, fmt.Errorf("%s is not a regular file", path)
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscallNoFollow, 0)
	if err != nil {
		return nil, false, err
	}
	defer f.Close()
	if fst, err := f.Stat(); err != nil || !os.SameFile(st, fst) || linkCount(fst) > 1 {
		return nil, false, fmt.Errorf("%s changed or is hardlinked; refusing to read it", path)
	}
	b, err := io.ReadAll(f)
	return b, true, err
}

// replaceFile writes a fresh file at path (never through an existing
// symlink or hardlink); ownership is restored by the caller's chown pass.
func replaceFile(path string, data []byte) error {
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscallNoFollow, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// chownTree hands every entry under root to o without following symlinks.
func chownTree(root string, o owner) error {
	var errs []error
	walkErr := filepath.WalkDir(root, func(path string, _ fs.DirEntry, err error) error {
		if err != nil {
			errs = append(errs, err)
			return nil
		}
		if err := os.Lchown(path, o.uid, o.gid); err != nil {
			errs = append(errs, err)
		}
		return nil
	})
	return errors.Join(append(errs, walkErr)...)
}

// hardenCheckout replaces the worker-writable .git/config with a minimal one
// before root git runs in it (git executes commands named by core.fsmonitor,
// filter drivers, credential helpers, url rewrites, ...). Only inert values
// survive: a validated origin URL, the current branch's origin upstream and
// the commit identity. Same policy as scripts/harden-git-checkout.sh, minus
// deleting nested repos (a call workspace may legitimately hold clones; the
// supervisor's git never recurses into them).
func hardenCheckout(dir, remote string) error {
	gd, err := gitDir(dir)
	if err != nil {
		return err
	}
	if exists(filepath.Join(gd, "commondir")) {
		return fmt.Errorf("%s/commondir exists", gd)
	}
	old := filepath.Join(gd, "config")
	get := func(key string) string {
		if st, err := os.Lstat(old); err != nil || !st.Mode().IsRegular() {
			return ""
		}
		// `git config --file` parses without repo context (and without
		// includes): nothing from the checkout executes here.
		out, err := git("/", "config", "--file", old, "--get", key)
		if err != nil {
			return ""
		}
		v := strings.TrimSuffix(out, "\n")
		if strings.ContainsFunc(v, func(r rune) bool { return r < 0x20 || r == 0x7f }) {
			return ""
		}
		return v
	}
	headRef := ""
	if b, ok, _ := readRegular(filepath.Join(gd, "HEAD")); ok {
		headRef = strings.TrimSpace(strings.TrimPrefix(string(b), "ref: refs/heads/"))
		if !validRef(headRef) {
			headRef = ""
		}
	}
	keep := [][2]string{}
	if url := get("remote.origin.url"); url != "" && (url == remote || strings.HasPrefix(url, "https://")) {
		keep = append(keep, [2]string{"remote.origin.url", url}, [2]string{"remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"})
	}
	if headRef != "" {
		r, m := get("branch."+headRef+".remote"), get("branch."+headRef+".merge")
		if r == "origin" && strings.HasPrefix(m, "refs/heads/") && validRef(strings.TrimPrefix(m, "refs/heads/")) {
			keep = append(keep, [2]string{"branch." + headRef + ".remote", r}, [2]string{"branch." + headRef + ".merge", m})
		}
	}
	for _, k := range []string{"user.name", "user.email"} {
		if v := get(k); v != "" {
			keep = append(keep, [2]string{k, v})
		}
	}
	_ = os.Remove(filepath.Join(gd, "config.worktree"))
	base := "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n"
	if err := replaceFile(old, []byte(base)); err != nil {
		return err
	}
	for _, kv := range keep {
		// git's own writer quotes and escapes the preserved values.
		if out, err := git("/", "config", "--file", old, kv[0], kv[1]); err != nil {
			return fmt.Errorf("git config %s: %v: %s", kv[0], err, out)
		}
	}
	return nil
}

func validRef(r string) bool {
	if r == "" || strings.Contains(r, "..") {
		return false
	}
	for _, ch := range r {
		if !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || strings.ContainsRune("._/-", ch)) {
			return false
		}
	}
	return true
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
		"-c", "core.sshCommand=ssh", "-c", "core.pager=cat", "-c", "protocol.ext.allow=never"), args...)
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
