package memory

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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
	cmd := exec.Command("git", args...)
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
