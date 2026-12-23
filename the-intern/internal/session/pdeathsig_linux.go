//go:build linux

package session

import "syscall"

// notifyParentDeath asks the kernel to SIGTERM this process when its parent
// dies, so an orphaned coordinator shuts down (and its backend process group,
// which carries its own SIGKILL pdeathsig, dies with it). Best-effort.
func notifyParentDeath() {
	syscall.Syscall(syscall.SYS_PRCTL, syscall.PR_SET_PDEATHSIG, uintptr(syscall.SIGTERM), 0)
}
