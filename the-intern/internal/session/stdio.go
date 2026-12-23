package session

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"sync"
	"syscall"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/protocol"
)

// ServeStdio runs the session protocol over stdin/stdout until shutdown.
// fileConfig is the --config file contents (nil means the initialize request
// must carry the config). Returns the process exit code.
//
// Lifecycle guarantees: a shutdown request, stdin closing, SIGINT/SIGTERM/
// SIGHUP, or (on Linux, via pdeathsig) the coordinator's own death all
// terminate the active backend process group; every graceful path checkpoints
// memory before exiting.
func ServeStdio(fileConfig []byte, in io.Reader, out io.Writer, version string) int {
	w := protocol.NewWriter(out)

	// Ask the kernel to signal us if our parent dies, so the stdin-closed
	// path is not the only line of defense (best-effort, Linux only).
	notifyParentDeath()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(sigCh)

	type readResult struct {
		req protocol.Request
		err error
	}
	reqCh := make(chan readResult)
	go func() {
		r := protocol.NewReader(in)
		for {
			req, err := r.Next()
			reqCh <- readResult{req, err}
			if err == io.EOF {
				return
			}
		}
	}()

	var sess *Session

	// Turn state. busy is cleared by the turn goroutine itself, just before
	// it emits the turn's terminal event, so a client that reacts to that
	// event never races a stale busy flag.
	var mu sync.Mutex
	busy := false
	var turnCancel context.CancelFunc
	var activeTurnID string
	var activeDone chan struct{}

	shutdown := func(reason string) int {
		mu.Lock()
		cancel, done := turnCancel, activeDone
		mu.Unlock()
		if cancel != nil {
			cancel()
		}
		if done != nil {
			<-done // the goroutine emits interrupted/answer and returns
		}
		ok := true
		if sess != nil {
			ok = sess.FinalCheckpoint()
		}
		w.Emit(protocol.Event{Event: protocol.EventShutdown, Reason: reason, OK: protocol.Bool(ok)})
		return 0
	}

	for {
		select {
		case sig := <-sigCh:
			return shutdown("signal:" + sig.String())

		case rr := <-reqCh:
			if rr.err == io.EOF {
				return shutdown("stdin_closed")
			}
			if rr.err != nil {
				w.Emit(protocol.Event{Event: protocol.EventError, Message: rr.err.Error()})
				continue
			}
			req := rr.req
			switch req.Type {
			case protocol.RequestInitialize:
				if sess != nil {
					w.Emit(protocol.Event{Event: protocol.EventError, ID: req.ID, Message: "session is already initialized"})
					continue
				}
				raw := fileConfig
				if raw == nil {
					raw = req.Config
				}
				if len(raw) == 0 {
					w.Emit(protocol.Event{Event: protocol.EventError, ID: req.ID, Message: "no config: pass --config or a config field on initialize"})
					continue
				}
				cfg, err := LoadConfig(raw)
				if err != nil {
					w.Emit(protocol.Event{Event: protocol.EventError, ID: req.ID, Message: err.Error()})
					continue
				}
				s, err := New(cfg, w, req.ID, version)
				if err != nil {
					w.Emit(protocol.Event{Event: protocol.EventError, ID: req.ID, Message: err.Error()})
					continue
				}
				sess = s

			case protocol.RequestTurn:
				if sess == nil {
					w.Emit(protocol.Event{Event: protocol.EventError, ID: req.ID, Message: "not initialized"})
					continue
				}
				if req.Message == "" {
					w.Emit(protocol.Event{Event: protocol.EventError, ID: req.ID, Message: "turn needs a message"})
					continue
				}
				mu.Lock()
				if busy {
					otherID := activeTurnID
					mu.Unlock()
					w.Emit(protocol.Event{Event: protocol.EventError, ID: req.ID,
						Message: fmt.Sprintf("a turn is already active (request %q); interrupt it first", otherID)})
					continue
				}
				ctx, cancel := context.WithCancel(context.Background())
				done := make(chan struct{})
				busy = true
				turnCancel = cancel
				activeTurnID = req.ID
				activeDone = done
				mu.Unlock()
				go func(id, msg string) {
					defer close(done)
					defer cancel()
					sess.Turn(ctx, id, msg, func() {
						mu.Lock()
						busy = false
						turnCancel = nil
						activeTurnID = ""
						mu.Unlock()
					})
				}(req.ID, req.Message)

			case protocol.RequestInterrupt:
				mu.Lock()
				cancel := turnCancel
				active := busy
				mu.Unlock()
				if !active || cancel == nil {
					w.Emit(protocol.Event{Event: protocol.EventError, ID: req.ID, Message: "no active turn to interrupt"})
					continue
				}
				cancel()
				// The turn goroutine emits the interrupted event; the loop
				// keeps serving meanwhile.

			case protocol.RequestShutdown:
				return shutdown("client_request")

			default:
				w.Emit(protocol.Event{Event: protocol.EventError, ID: req.ID, Message: fmt.Sprintf("unknown request type %q", req.Type)})
			}
		}
	}
}
