package telegram

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func testClient(t *testing.T, handler http.HandlerFunc) (*Client, *httptest.Server) {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	c := NewClient("tok")
	c.BaseURL = srv.URL
	c.Sentinel = filepath.Join(t.TempDir(), "sent")
	return c, srv
}

func TestSendSuccessWritesSentinel(t *testing.T) {
	var got map[string]any
	c, _ := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &got)
		w.Write([]byte(`{"ok":true}`))
	})
	if err := c.Send("42", "7", "hello **world**"); err != nil {
		t.Fatal(err)
	}
	if got["parse_mode"] != "MarkdownV2" || got["text"] != "hello *world*" {
		t.Fatalf("payload %v", got)
	}
	rp := got["reply_parameters"].(map[string]any)
	if rp["message_id"].(float64) != 7 || rp["allow_sending_without_reply"] != true {
		t.Fatalf("reply_parameters %v", rp)
	}
	if _, err := os.Stat(c.Sentinel); err != nil {
		t.Fatalf("sentinel not written: %v", err)
	}
}

func TestSendOkFalseIsFailure(t *testing.T) {
	c, _ := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"ok":false,"description":"Bad Request: chat not found"}`))
	})
	if err := c.Send("42", "", "hi"); err == nil {
		t.Fatal("HTTP 200 with ok:false must fail")
	}
	if _, err := os.Stat(c.Sentinel); !os.IsNotExist(err) {
		t.Fatal("sentinel must not be written on failure")
	}
}

func TestSendEntitiesFallbackToPlain(t *testing.T) {
	calls := 0
	var second map[string]any
	c, _ := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		body, _ := io.ReadAll(r.Body)
		if calls == 1 {
			w.WriteHeader(http.StatusBadRequest)
			w.Write([]byte(`{"ok":false,"description":"Bad Request: can't parse entities: boom"}`))
			return
		}
		_ = json.Unmarshal(body, &second)
		w.Write([]byte(`{"ok":true}`))
	})
	if err := c.Send("42", "", "tricky ` text"); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatalf("expected plain fallback call, got %d calls", calls)
	}
	if _, has := second["parse_mode"]; has {
		t.Fatal("fallback must be a plain send")
	}
	if second["text"] != "tricky ` text" {
		t.Fatalf("fallback text %v", second["text"])
	}
	if _, err := os.Stat(c.Sentinel); err != nil {
		t.Fatal("sentinel must be written after successful fallback")
	}
}

func TestReact(t *testing.T) {
	var got map[string]any
	var path string
	c, _ := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &got)
		w.Write([]byte(`{"ok":true}`))
	})
	if err := c.React("42", "7", ""); err != nil {
		t.Fatal(err)
	}
	if path != "/bottok/setMessageReaction" {
		t.Fatalf("path %q", path)
	}
	reaction := got["reaction"].([]any)[0].(map[string]any)
	if reaction["emoji"] != "👀" {
		t.Fatalf("default emoji %v", reaction)
	}
}

func TestSendValidation(t *testing.T) {
	c := NewClient("")
	if err := c.Send("1", "", "x"); err == nil {
		t.Fatal("missing token must fail")
	}
	c = NewClient("tok")
	if err := c.Send("", "", "x"); err == nil {
		t.Fatal("missing chat must fail")
	}
	if err := c.Send("1", "", ""); err == nil {
		t.Fatal("missing text must fail")
	}
	if err := c.Send("1", "notanumber", "x"); err == nil {
		t.Fatal("bad reply id must fail")
	}
}
