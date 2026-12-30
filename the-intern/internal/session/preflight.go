// Preflight validation: everything the session depends on is checked at
// initialize time, before the ready event — a misconfigured deployment must
// fail its initialize, never its first turn.
package session

import (
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"syscall"
)

// privilegedGroups a worker must not belong to: membership grants (or
// conventionally grants) root escalation, which defeats the supervisor/worker
// separation. the-intern-dev's sudoers has `%sudo ALL=(ALL) NOPASSWD:ALL`.
var privilegedGroups = map[string]bool{"sudo": true, "wheel": true, "admin": true, "root": true}

// backendBinary is the CLI executable a backend runs on.
func backendBinary(backend string) string {
	if backend == "codex" {
		return "codex"
	}
	return "claude" // claude and agy both ride the claude CLI
}

// validateBackendBinary fails when the backend CLI is not on PATH.
func validateBackendBinary(backend string) error {
	bin := backendBinary(backend)
	if _, err := exec.LookPath(bin); err != nil {
		return fmt.Errorf("backend %q needs the %q executable, which is not available: %w", backend, bin, err)
	}
	return nil
}

// validateWorker resolves and vets the configured worker identity:
//   - the user must exist;
//   - it must not be root, and (while the supervisor holds the signing key)
//     must not share the supervisor's uid;
//   - a non-root supervisor can only "switch" to itself;
//   - a root supervisor must get a genuinely unprivileged worker: membership
//     in a sudo-granting group is refused.
//
// Returns nil (no switching) when no worker is configured.
func validateWorker(username string) (*user.User, error) {
	if username == "" {
		return nil, nil
	}
	u, err := user.Lookup(username)
	if err != nil {
		return nil, fmt.Errorf("worker user %q: %w", username, err)
	}
	if u.Uid == "0" {
		return nil, fmt.Errorf("worker user %q resolves to uid 0", username)
	}
	if os.Getenv("APP_PRIVATE_KEY") != "" && u.Uid == strconv.Itoa(os.Getuid()) {
		return nil, fmt.Errorf("worker user %q shares the supervisor's uid", username)
	}
	if os.Getuid() != 0 {
		if cur, err := user.Current(); err == nil && cur.Uid == u.Uid {
			return u, nil
		}
		return nil, fmt.Errorf("worker user %q configured but the supervisor is not root and cannot switch to it", username)
	}
	gids, err := u.GroupIds()
	if err != nil {
		return nil, fmt.Errorf("worker user %q: list groups: %w", username, err)
	}
	for _, gid := range gids {
		g, err := user.LookupGroupId(gid)
		if err != nil {
			continue
		}
		if privilegedGroups[g.Name] {
			return nil, fmt.Errorf("worker user %q is a member of privileged group %q (sudo-capable); the worker must be genuinely unprivileged", username, g.Name)
		}
	}
	return u, nil
}

// validateWritable fails unless the worker (or, with no worker configured,
// the current user) can write path — including being able to reach it: every
// ancestor directory must grant the worker traversal (x), or the backend's
// chdir would fail at spawn time. The check is ownership/mode based so a root
// supervisor can vet paths on the worker's behalf.
func validateWritable(path, what string, worker *user.User) error {
	st, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("%s %s: %w", what, path, err)
	}
	u := worker
	if u == nil {
		cur, err := user.Current()
		if err != nil {
			return fmt.Errorf("%s %s: resolve current user: %w", what, path, err)
		}
		u = cur
	}
	ok, err := accessibleBy(st, u, 0o2) // write
	if err != nil {
		return fmt.Errorf("%s %s: %w", what, path, err)
	}
	if !ok {
		return fmt.Errorf("%s %s is not writable by worker %q (owner/permissions forbid it)", what, path, u.Username)
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return fmt.Errorf("%s %s: %w", what, path, err)
	}
	for dir := filepath.Dir(abs); ; dir = filepath.Dir(dir) {
		st, err := os.Stat(dir)
		if err != nil {
			return fmt.Errorf("%s %s: ancestor %s: %w", what, path, dir, err)
		}
		ok, err := accessibleBy(st, u, 0o1) // traverse
		if err != nil {
			return fmt.Errorf("%s %s: ancestor %s: %w", what, path, dir, err)
		}
		if !ok {
			return fmt.Errorf("%s %s is not reachable by worker %q: ancestor directory %s denies traversal", what, path, u.Username, dir)
		}
		if dir == filepath.Dir(dir) {
			return nil
		}
	}
}

// accessibleBy computes unix access (want: 0o4 read, 0o2 write, 0o1 execute/
// traverse) to st for user u — owner, group (including supplementary groups),
// then other.
func accessibleBy(st os.FileInfo, u *user.User, want uint32) (bool, error) {
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok {
		return false, fmt.Errorf("no unix stat data")
	}
	uid, err := strconv.ParseUint(u.Uid, 10, 32)
	if err != nil {
		return false, fmt.Errorf("bad uid %q", u.Uid)
	}
	if uid == 0 {
		return true, nil
	}
	mode := uint32(st.Mode().Perm())
	if sys.Uid == uint32(uid) {
		return mode>>6&want == want, nil
	}
	gids, err := u.GroupIds()
	if err != nil {
		return false, fmt.Errorf("list groups: %w", err)
	}
	for _, g := range append(gids, u.Gid) {
		if gid, err := strconv.ParseUint(g, 10, 32); err == nil && sys.Gid == uint32(gid) {
			return mode>>3&want == want, nil
		}
	}
	return mode&want == want, nil
}

// validateWorkspace checks every path the worker must be able to write: the
// working directory, the memory directory and its memory file (convo.md) when
// they exist, and the persistent credential directories.
func validateWorkspace(cfg Config, workdir, memDir string, worker *user.User) error {
	if err := validateWritable(workdir, "workdir", worker); err != nil {
		return err
	}
	if memDir != "" && memDir != workdir {
		if err := validateWritable(memDir, "memory dir", worker); err != nil {
			return err
		}
	}
	if memDir != "" && cfg.Memory.File != "" {
		memFile := filepath.Join(memDir, cfg.Memory.File)
		if _, err := os.Stat(memFile); err == nil {
			if err := validateWritable(memFile, "memory file", worker); err != nil {
				return err
			}
		}
	}
	if cfg.StateDir != "" {
		for _, sub := range []string{"claude", "codex"} {
			if err := validateWritable(filepath.Join(cfg.StateDir, sub), "credential dir", worker); err != nil {
				return err
			}
		}
	}
	return nil
}
