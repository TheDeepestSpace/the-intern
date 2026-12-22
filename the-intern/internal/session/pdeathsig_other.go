//go:build !linux

package session

// notifyParentDeath is Linux-only; elsewhere the stdin-closed path covers
// parent termination.
func notifyParentDeath() {}
