//go:build linux

package backend

import (
	"os/exec"
	"syscall"
)

// setSysProcAttr puts the backend in its own process group (so the whole tree
// can be killed) and asks the kernel to SIGKILL it if the coordinator dies —
// parent termination must never leave a backend running.
func setSysProcAttr(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid:   true,
		Pdeathsig: syscall.SIGKILL,
	}
}
