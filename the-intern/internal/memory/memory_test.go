package memory

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/runconfig"
)

func TestTruncateForPrompt(t *testing.T) {
	if got := truncateForPrompt([]byte("short")); got != "short" {
		t.Fatalf("got %q", got)
	}
	// Over the limit: cut to the last 20 KiB on a line boundary.
	line := strings.Repeat("x", 99) + "\n" // 100 bytes
	buf := []byte(strings.Repeat(line, 250))
	got := truncateForPrompt(buf)
	if len(got) > promptContextBytes {
		t.Fatalf("still too big: %d", len(got))
	}
	if !strings.HasPrefix(got, "x") || strings.HasPrefix(got, "\n") {
		t.Fatalf("not on a line boundary: %q...", got[:10])
	}
	if len(got) != 20400 { // 204 full lines fit in 20480; cut lands mid-line -> next boundary
		t.Fatalf("unexpected length %d", len(got))
	}
}

func gitT(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "safe.directory=*"}, args...)...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v: %s", args, err, out)
	}
	return string(out)
}

// End-to-end against a local bare remote: clone when the dir is missing,
// adopt (and never delete) when it exists, persist commits and pushes.
func TestConvoCloneAdoptPersist(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	root := t.TempDir()
	remote := filepath.Join(root, "remote.git")
	gitT(t, root, "init", "--bare", "-b", "telegram", remote)

	seed := filepath.Join(root, "seed")
	gitT(t, root, "clone", remote, seed)
	gitT(t, seed, "checkout", "-b", "telegram")
	if err := os.WriteFile(filepath.Join(seed, "convo.md"), []byte("# Ongoing\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitT(t, seed, "add", "convo.md")
	gitT(t, seed, "commit", "-m", "init")
	gitT(t, seed, "push", "origin", "telegram")

	spec := runconfig.MemorySpec{
		Kind: "chat", Key: "telegram:1", Dir: filepath.Join(root, "ws"),
		File: "convo.md", Remote: remote, Branch: "telegram",
	}
	mem, err := Open(spec)
	if err != nil {
		t.Fatal(err)
	}
	ctx, err := mem.Context()
	if err != nil || ctx != "# Ongoing\n" {
		t.Fatalf("context %q err %v", ctx, err)
	}

	// Simulate the agent appending, then persist.
	if err := os.WriteFile(filepath.Join(spec.Dir, "convo.md"), []byte("# Ongoing\n- did a thing\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitT(t, spec.Dir, "config", "user.name", "t")
	gitT(t, spec.Dir, "config", "user.email", "t@t")
	if err := mem.Persist("telegram: update convo.md"); err != nil {
		t.Fatal(err)
	}
	if out := gitT(t, root, "clone", remote, filepath.Join(root, "verify")); out == "" {
		_ = out
	}
	b, err := os.ReadFile(filepath.Join(root, "verify", "convo.md"))
	if err != nil || string(b) != "# Ongoing\n- did a thing\n" {
		t.Fatalf("persisted content %q err %v", b, err)
	}

	// Adopt: opening again on the existing dir must not reclone or delete it.
	marker := filepath.Join(spec.Dir, "scratch.txt")
	if err := os.WriteFile(marker, []byte("keep me"), 0o644); err != nil {
		t.Fatal(err)
	}
	mem2, err := Open(spec)
	if err != nil {
		t.Fatal(err)
	}
	if err := mem2.Persist("no-op"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("adopted workspace was disturbed: %v", err)
	}

	// Persist with a remote that moved: push is rejected, fetch+rebase retries.
	other := filepath.Join(root, "other")
	gitT(t, root, "clone", "--branch", "telegram", remote, other)
	if err := os.WriteFile(filepath.Join(other, "note.md"), []byte("n\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitT(t, other, "add", "note.md")
	gitT(t, other, "commit", "-m", "concurrent")
	gitT(t, other, "push", "origin", "telegram")

	if err := os.WriteFile(filepath.Join(spec.Dir, "convo.md"), []byte("# Ongoing\n- did a thing\n- another\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := mem2.Persist("telegram: update convo.md again"); err != nil {
		t.Fatalf("persist with rebase retry: %v", err)
	}
}

func TestNoneMemory(t *testing.T) {
	mem, err := Open(runconfig.MemorySpec{Kind: "none"})
	if err != nil {
		t.Fatal(err)
	}
	if ctx, err := mem.Context(); err != nil || ctx != "" {
		t.Fatalf("ctx %q err %v", ctx, err)
	}
	if err := mem.Persist("x"); err != nil {
		t.Fatal(err)
	}
}

func TestOpenFailsClosed(t *testing.T) {
	if _, err := Open(runconfig.MemorySpec{Kind: "chat"}); err == nil {
		t.Fatal("chat without dir should fail")
	}
	if _, err := Open(runconfig.MemorySpec{Kind: "chat", Dir: "does-not-exist", Adopt: true}); err == nil {
		t.Fatal("adopt-only with missing dir should fail")
	}
	if _, err := Open(runconfig.MemorySpec{Kind: "issue", Key: "issue:x#1"}); err == nil {
		t.Fatal("issue memory is not implemented yet and must say so")
	}
}

// remoteFixture is a bare remote whose `telegram` branch holds convo.md, a
// call workspace cloned through Open, and a second writer (the Telegram job).
type remoteFixture struct {
	root, remote, other string
	spec                runconfig.MemorySpec
	mem                 Memory
}

func newRemoteFixture(t *testing.T, initial string) *remoteFixture {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	for _, kv := range [][2]string{{"GIT_AUTHOR_NAME", "t"}, {"GIT_AUTHOR_EMAIL", "t@t"}, {"GIT_COMMITTER_NAME", "t"}, {"GIT_COMMITTER_EMAIL", "t@t"}} {
		t.Setenv(kv[0], kv[1])
	}
	f := &remoteFixture{root: t.TempDir()}
	f.remote = filepath.Join(f.root, "remote.git")
	gitT(t, f.root, "init", "--bare", "-b", "telegram", f.remote)
	seed := filepath.Join(f.root, "seed")
	gitT(t, f.root, "clone", f.remote, seed)
	gitT(t, seed, "checkout", "-b", "telegram")
	writeT(t, filepath.Join(seed, "convo.md"), initial)
	gitT(t, seed, "add", "convo.md")
	gitT(t, seed, "commit", "-m", "init")
	gitT(t, seed, "push", "origin", "telegram")
	f.spec = runconfig.MemorySpec{
		Kind: "chat", Key: "telegram:1", Dir: filepath.Join(f.root, "ws"),
		File: "convo.md", Remote: f.remote, Branch: "telegram",
	}
	mem, err := Open(f.spec)
	if err != nil {
		t.Fatal(err)
	}
	f.mem = mem
	f.other = filepath.Join(f.root, "other")
	gitT(t, f.root, "clone", "--branch", "telegram", f.remote, f.other)
	return f
}

func writeT(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func readT(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// otherWrites is the concurrent writer: replace convo.md and push.
func (f *remoteFixture) otherWrites(t *testing.T, content string) {
	t.Helper()
	gitT(t, f.other, "pull", "--rebase", "origin", "telegram")
	writeT(t, filepath.Join(f.other, "convo.md"), content)
	gitT(t, f.other, "commit", "-am", "concurrent")
	gitT(t, f.other, "push", "origin", "telegram")
}

func (f *remoteFixture) remoteConvo(t *testing.T) string {
	t.Helper()
	return gitT(t, f.root, "--git-dir", f.remote, "show", "telegram:convo.md")
}

func (f *remoteFixture) wsConvo(t *testing.T) string {
	return readT(t, filepath.Join(f.spec.Dir, "convo.md"))
}

func assertCleanCheckout(t *testing.T, dir string) {
	t.Helper()
	for _, p := range []string{"rebase-merge", "rebase-apply", "MERGE_HEAD"} {
		if _, err := os.Lstat(filepath.Join(dir, ".git", p)); err == nil {
			t.Fatalf("%s left in progress", p)
		}
	}
	if s := readT(t, filepath.Join(dir, "convo.md")); strings.Contains(s, "<<<<<<<") || strings.Contains(s, ">>>>>>>") {
		t.Fatalf("conflict markers in convo.md: %q", s)
	}
}

// A Telegram run appends while a call is mid-flight: both appends survive,
// and the call keeps checkpointing normally for several more turns.
func TestConcurrentWriterKeepsBothSides(t *testing.T) {
	f := newRemoteFixture(t, "# Ongoing\n- a\n")
	ws := filepath.Join(f.spec.Dir, "convo.md")

	writeT(t, ws, "# Ongoing\n- a\n- call 1\n")
	if err := f.mem.Persist("turn 1"); err != nil {
		t.Fatal(err)
	}
	f.otherWrites(t, "# Ongoing\n- a\n- call 1\n- telegram\n")
	writeT(t, ws, "# Ongoing\n- a\n- call 1\n- call 2\n")
	if err := f.mem.Persist("turn 2"); err != nil {
		t.Fatalf("persist over a concurrent append: %v", err)
	}
	assertCleanCheckout(t, f.spec.Dir)
	for _, want := range []string{"- telegram\n", "- call 2\n"} {
		if got := f.remoteConvo(t); !strings.Contains(got, want) {
			t.Fatalf("remote lost %q: %q", want, got)
		}
		if got := f.wsConvo(t); !strings.Contains(got, want) {
			t.Fatalf("workspace lost %q: %q", want, got)
		}
	}

	// Later turns append to the merged file and keep pushing.
	for i := 3; i <= 4; i++ {
		line := "- call " + string(rune('0'+i)) + "\n"
		writeT(t, ws, f.wsConvo(t)+line)
		if err := f.mem.Persist("turn"); err != nil {
			t.Fatalf("turn %d: %v", i, err)
		}
		if got := f.remoteConvo(t); !strings.Contains(got, line) || !strings.Contains(got, "- telegram\n") {
			t.Fatalf("turn %d remote %q", i, got)
		}
	}
	assertCleanCheckout(t, f.spec.Dir)
}

// One side compacts the file while the other appends: nothing is lost (the
// union keeps the pre-compaction lines too; the next compaction drops them).
func TestCompactionVersusAppend(t *testing.T) {
	f := newRemoteFixture(t, "# Ongoing\n- a\n- b\n")
	f.otherWrites(t, "# Ongoing\nsummary of a and b\n")
	writeT(t, filepath.Join(f.spec.Dir, "convo.md"), "# Ongoing\n- a\n- b\n- c\n")
	if err := f.mem.Persist("turn"); err != nil {
		t.Fatal(err)
	}
	assertCleanCheckout(t, f.spec.Dir)
	got := f.remoteConvo(t)
	for _, want := range []string{"summary of a and b\n", "- c\n"} {
		if !strings.Contains(got, want) {
			t.Fatalf("lost %q: %q", want, got)
		}
	}
}

// A conflict union cannot resolve (another file the worker committed) fails
// the checkpoint but leaves no rebase in progress.
func TestFailedRebaseIsAborted(t *testing.T) {
	f := newRemoteFixture(t, "# Ongoing\n")
	writeT(t, filepath.Join(f.other, "note.md"), "theirs\n")
	gitT(t, f.other, "add", "note.md")
	gitT(t, f.other, "commit", "-m", "note")
	gitT(t, f.other, "push", "origin", "telegram")
	writeT(t, filepath.Join(f.spec.Dir, "note.md"), "ours\n")
	gitT(t, f.spec.Dir, "add", "note.md")
	gitT(t, f.spec.Dir, "commit", "-m", "note")

	writeT(t, filepath.Join(f.spec.Dir, "convo.md"), "# Ongoing\n- x\n")
	if err := f.mem.Persist("turn"); err == nil {
		t.Fatal("expected a rebase failure")
	}
	assertCleanCheckout(t, f.spec.Dir)
	if got := readT(t, filepath.Join(f.spec.Dir, "note.md")); got != "ours\n" {
		t.Fatalf("note.md %q", got)
	}
	if got := f.wsConvo(t); got != "# Ongoing\n- x\n" {
		t.Fatalf("convo.md %q", got)
	}
}

// A checkout an older binary left mid-rebase (conflict markers in convo.md,
// plus lines the agent appended afterwards) recovers on the next Persist.
func TestRecoversInterruptedRebase(t *testing.T) {
	f := newRemoteFixture(t, "# Ongoing\n")
	f.otherWrites(t, "# Ongoing\n- telegram\n")
	ws := filepath.Join(f.spec.Dir, "convo.md")
	writeT(t, ws, "# Ongoing\n- call\n")
	gitT(t, f.spec.Dir, "commit", "-am", "call")
	gitT(t, f.spec.Dir, "fetch", "origin")
	cmd := exec.Command("git", "rebase", "origin/telegram")
	cmd.Dir = f.spec.Dir
	if err := cmd.Run(); err == nil {
		t.Fatal("expected the legacy rebase to conflict")
	}
	writeT(t, ws, readT(t, ws)+"- after\n")

	if err := f.mem.Persist("turn"); err != nil {
		t.Fatal(err)
	}
	assertCleanCheckout(t, f.spec.Dir)
	got := f.remoteConvo(t)
	for _, want := range []string{"- telegram\n", "- call\n", "- after\n"} {
		if !strings.Contains(got, want) {
			t.Fatalf("lost %q: %q", want, got)
		}
	}
	if strings.Contains(got, "<<<<<<<") || strings.Contains(got, "=======") {
		t.Fatalf("markers committed: %q", got)
	}
}

func TestStripConflictMarkers(t *testing.T) {
	in := "Title\n=======\n<<<<<<< HEAD\nours\n||||||| base\nold\n=======\ntheirs\n>>>>>>> abc (msg)\ntail\n"
	got, changed := stripConflictMarkers([]byte(in))
	if !changed || string(got) != "Title\n=======\nours\ntheirs\ntail\n" {
		t.Fatalf("changed=%v got %q", changed, got)
	}
	if _, changed := stripConflictMarkers([]byte("Title\n=======\n")); changed {
		t.Fatal("a setext heading is not a conflict")
	}
}

// The worker-writable .git/config is rebuilt from inert values only.
func TestHardenCheckoutDropsUntrustedConfig(t *testing.T) {
	f := newRemoteFixture(t, "# Ongoing\n")
	ws := f.spec.Dir
	gitT(t, ws, "config", "user.name", "bot")
	for _, kv := range [][2]string{
		{"core.fsmonitor", "touch /tmp/pwned"},
		{"filter.x.clean", "touch /tmp/pwned"},
		{"credential.helper", "!touch /tmp/pwned"},
		{"url.https://evil.example/.insteadOf", "https://github.com/"},
		{"include.path", "/tmp/evil"},
	} {
		gitT(t, ws, "config", kv[0], kv[1])
	}
	if err := hardenCheckout(ws, f.remote); err != nil {
		t.Fatal(err)
	}
	cfg := readT(t, filepath.Join(ws, ".git", "config"))
	for _, bad := range []string{"fsmonitor", "filter", "credential", "insteadOf", "include", "pwned"} {
		if strings.Contains(cfg, bad) {
			t.Fatalf("%s survived: %s", bad, cfg)
		}
	}
	for _, want := range []string{f.remote, "name = bot", "merge = refs/heads/telegram"} {
		if !strings.Contains(cfg, want) {
			t.Fatalf("%q dropped: %s", want, cfg)
		}
	}
	if err := f.mem.Persist("still works"); err != nil {
		t.Fatal(err)
	}
}

// Under a root supervisor with umask 077, every checkpoint — successful or
// not — leaves the whole workspace owned by the worker, convo.md included
// after a rebase replaced it. Runs only as root (CI runs it under sudo).
func TestRootSupervisorOwnership(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("needs root")
	}
	old := syscall.Umask(0o077)
	defer syscall.Umask(old)
	const uid, gid = 65534, 65534
	f := newRemoteFixture(t, "# Ongoing\n")
	c := f.mem.(*convo)
	c.owner = &owner{uid: uid, gid: gid}
	if err := chownTree(f.spec.Dir, *c.owner); err != nil {
		t.Fatal(err)
	}
	checkOwned := func(when string) {
		t.Helper()
		_ = filepath.WalkDir(f.spec.Dir, func(p string, _ os.DirEntry, err error) error {
			if err != nil {
				t.Fatal(err)
			}
			st, _ := os.Lstat(p)
			sys := st.Sys().(*syscall.Stat_t)
			if sys.Uid != uid || sys.Gid != gid {
				t.Fatalf("%s: %s owned by %d:%d", when, p, sys.Uid, sys.Gid)
			}
			return nil
		})
		st, err := os.Stat(filepath.Join(f.spec.Dir, "convo.md"))
		if err != nil || st.Mode().Perm()&0o600 != 0o600 {
			t.Fatalf("%s: convo.md mode %v err %v", when, st.Mode(), err)
		}
	}

	f.otherWrites(t, "# Ongoing\n- telegram\n")
	writeT(t, filepath.Join(f.spec.Dir, "convo.md"), "# Ongoing\n- call\n")
	if err := f.mem.Persist("turn 1"); err != nil {
		t.Fatal(err)
	}
	checkOwned("after a rebased checkpoint")

	// A failing checkpoint (remote gone) still hands everything back.
	writeT(t, filepath.Join(f.spec.Dir, "convo.md"), f.wsConvo(t)+"- more\n")
	if err := os.Rename(f.remote, f.remote+".gone"); err != nil {
		t.Fatal(err)
	}
	if err := f.mem.Persist("turn 2"); err == nil {
		t.Fatal("expected push failure")
	}
	checkOwned("after a failed checkpoint")
}
