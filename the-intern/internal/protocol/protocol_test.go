package protocol

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"
	"sync"
	"testing"
)

func TestReader(t *testing.T) {
	in := strings.NewReader(`
{"type":"initialize","id":"1","config":{"backend":"claude"}}

{"type":"turn","id":"2","message":"hi"}
`)
	r := NewReader(in)

	req, err := r.Next()
	if err != nil || req.Type != RequestInitialize || req.ID != "1" || len(req.Config) == 0 {
		t.Fatalf("initialize: %+v err %v", req, err)
	}
	req, err = r.Next()
	if err != nil || req.Type != RequestTurn || req.Message != "hi" {
		t.Fatalf("turn: %+v err %v", req, err)
	}
	if _, err = r.Next(); err != io.EOF {
		t.Fatalf("want EOF, got %v", err)
	}
}

func TestReaderMalformed(t *testing.T) {
	r := NewReader(strings.NewReader("not json\n{\"id\":\"x\"}\n"))
	if _, err := r.Next(); err == nil || err == io.EOF {
		t.Fatalf("malformed line must error, got %v", err)
	}
	// A request without a type is also rejected.
	if _, err := r.Next(); err == nil || err == io.EOF {
		t.Fatalf("missing type must error, got %v", err)
	}
}

func TestWriterSingleLineEvents(t *testing.T) {
	var buf bytes.Buffer
	w := NewWriter(&buf)
	w.Emit(Event{Event: EventAnswer, ID: "2", Turn: 1, Result: "line1\nline2", IsError: Bool(false)})
	out := buf.String()
	if strings.Count(out, "\n") != 1 || !strings.HasSuffix(out, "\n") {
		t.Fatalf("event must be exactly one line: %q", out)
	}
	var ev Event
	if err := json.Unmarshal([]byte(out), &ev); err != nil {
		t.Fatal(err)
	}
	if ev.Result != "line1\nline2" || ev.IsError == nil || *ev.IsError {
		t.Fatalf("round trip: %+v", ev)
	}
}

func TestWriterConcurrent(t *testing.T) {
	var buf bytes.Buffer
	w := NewWriter(&buf)
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w.Emit(Event{Event: EventProgress, Stage: "backend_event"})
		}()
	}
	wg.Wait()
	for _, line := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		var ev Event
		if err := json.Unmarshal([]byte(line), &ev); err != nil {
			t.Fatalf("interlaced event line %q: %v", line, err)
		}
	}
}
