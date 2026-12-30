// Package protocol defines the-intern's session protocol: newline-delimited
// JSON requests from the client and newline-delimited JSON events back.
//
// The full contract (schema and example messages) lives in
// docs/session-protocol.md; this package is its single implementation.
package protocol

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"sync"
)

// Version is the protocol version announced in the ready event. A client must
// treat an unknown version as incompatible.
const Version = 1

// Request types (client -> server).
const (
	RequestInitialize = "initialize"
	RequestTurn       = "turn"
	RequestInterrupt  = "interrupt"
	RequestShutdown   = "shutdown"
)

// Event names (server -> client).
const (
	EventReady       = "ready"
	EventTurnStarted = "turn_started"
	EventProgress    = "progress"
	EventAnswer      = "answer"
	EventCheckpoint  = "checkpoint"
	EventInterrupted = "interrupted"
	EventError       = "error"
	EventShutdown    = "shutdown"
)

// Request is one client message. ID is an opaque client-chosen correlation
// id echoed back on the events the request produces. Config is only read on
// initialize; Message only on turn.
type Request struct {
	Type    string          `json:"type"`
	ID      string          `json:"id,omitempty"`
	Config  json.RawMessage `json:"config,omitempty"`
	Message string          `json:"message,omitempty"`
}

// Event is one server message. Fields are a union across event kinds; only
// the ones that apply to a given Event name are populated (see
// docs/session-protocol.md for the per-event shape).
type Event struct {
	Event string `json:"event"`
	ID    string `json:"id,omitempty"`

	// ready
	Protocol  int    `json:"protocol,omitempty"`
	Backend   string `json:"backend,omitempty"`
	Model     string `json:"model,omitempty"`
	MemoryKey string `json:"memory_key,omitempty"`
	Workdir   string `json:"workdir,omitempty"`
	Version   string `json:"version,omitempty"`

	// turn_started / progress / answer / checkpoint / interrupted
	Turn int `json:"turn,omitempty"`

	// progress
	Stage string          `json:"stage,omitempty"`
	Data  json.RawMessage `json:"data,omitempty"`

	// answer
	Result     string `json:"result,omitempty"`
	IsError    *bool  `json:"is_error,omitempty"`
	Failure    string `json:"failure,omitempty"`
	DurationMS int64  `json:"duration_ms,omitempty"`

	// checkpoint / shutdown
	OK     *bool  `json:"ok,omitempty"`
	Reason string `json:"reason,omitempty"`

	// error
	Message string `json:"message,omitempty"`
}

// Bool returns a pointer for the optional boolean event fields.
func Bool(v bool) *bool { return &v }

// maxRequestBytes bounds a single request line (a turn message lives inside
// it). 10 MiB is far beyond any real prompt and keeps a runaway client from
// exhausting memory.
const maxRequestBytes = 10 * 1024 * 1024

// Reader decodes newline-delimited requests.
type Reader struct {
	sc *bufio.Scanner
}

func NewReader(r io.Reader) *Reader {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), maxRequestBytes)
	return &Reader{sc: sc}
}

// Next returns the next request. io.EOF means the stream closed cleanly; any
// other error is a malformed line (the caller decides whether that is fatal).
func (r *Reader) Next() (Request, error) {
	for r.sc.Scan() {
		line := strings.TrimSpace(r.sc.Text())
		if line == "" {
			continue
		}
		var req Request
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			return Request{}, fmt.Errorf("malformed request line: %w", err)
		}
		if req.Type == "" {
			return Request{}, fmt.Errorf("request missing type")
		}
		return req, nil
	}
	if err := r.sc.Err(); err != nil {
		return Request{}, err
	}
	return Request{}, io.EOF
}

// Writer emits events as single JSON lines. Safe for concurrent use: a turn's
// progress events and the control loop's error events interleave but never
// interlace.
type Writer struct {
	mu  sync.Mutex
	out io.Writer
}

func NewWriter(w io.Writer) *Writer { return &Writer{out: w} }

func (w *Writer) Emit(ev Event) {
	raw, err := json.Marshal(ev)
	if err != nil {
		// An event we built ourselves should always marshal; degrade loudly
		// rather than silently dropping it.
		raw = []byte(fmt.Sprintf(`{"event":"error","message":"internal: marshal event: %s"}`, err))
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.out.Write(append(raw, '\n'))
}
