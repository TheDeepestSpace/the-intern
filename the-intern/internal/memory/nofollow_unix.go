//go:build unix

package memory

import (
	"os"
	"syscall"
)

const syscallNoFollow = syscall.O_NOFOLLOW

func linkCount(fi os.FileInfo) uint64 {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return uint64(st.Nlink)
	}
	return 1
}
