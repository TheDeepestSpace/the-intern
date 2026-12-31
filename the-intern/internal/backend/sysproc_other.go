//go:build !linux

package backend

import (
	"os/exec"
	"syscall"
)

// setSysProcAttr: no Pdeathsig outside Linux; process-group kill and the
// stdin-closed shutdown path still cover parent termination.
func setSysProcAttr(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}
