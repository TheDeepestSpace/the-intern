package runconfig

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/trigger"
)

type fixture struct {
	Name   string          `json:"name"`
	Agent  json.RawMessage `json:"agent"`
	Parsed trigger.Parsed  `json:"parsed"`
	Error  string          `json:"error"`
	Expect *struct {
		Backend        string        `json:"backend"`
		Model          string        `json:"model"`
		Effort         string        `json:"effort"`
		TimeoutSeconds int           `json:"timeout_seconds"`
		Access         []AccessEntry `json:"access"`
		MemoryKey      string        `json:"memory_key"`
		CallbackChatID string        `json:"callback_chat_id"`
		CallbackReply  string        `json:"callback_reply_to"`
		Request        string        `json:"request"`
	} `json:"expect"`
}

func TestResolveFixtures(t *testing.T) {
	raw, err := os.ReadFile("testdata/resolve.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures []fixture
	if err := json.Unmarshal(raw, &fixtures); err != nil {
		t.Fatal(err)
	}
	if len(fixtures) == 0 {
		t.Fatal("no fixtures")
	}
	for _, f := range fixtures {
		t.Run(f.Name, func(t *testing.T) {
			var def AgentDef
			if err := json.Unmarshal(f.Agent, &def); err != nil {
				t.Fatal(err)
			}
			cfg, err := Resolve(def, f.Parsed)
			if f.Error != "" {
				if err == nil {
					t.Fatalf("expected error containing %q, got config %+v", f.Error, cfg)
				}
				if !strings.Contains(err.Error(), f.Error) {
					t.Fatalf("error %q does not contain %q", err, f.Error)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			e := f.Expect
			if cfg.Backend != e.Backend {
				t.Errorf("backend: got %q want %q", cfg.Backend, e.Backend)
			}
			if cfg.Model != e.Model {
				t.Errorf("model: got %q want %q", cfg.Model, e.Model)
			}
			if cfg.Effort != e.Effort {
				t.Errorf("effort: got %q want %q", cfg.Effort, e.Effort)
			}
			if cfg.TimeoutSeconds != e.TimeoutSeconds {
				t.Errorf("timeout: got %d want %d", cfg.TimeoutSeconds, e.TimeoutSeconds)
			}
			if !reflect.DeepEqual(cfg.Access, e.Access) {
				t.Errorf("access: got %v want %v", cfg.Access, e.Access)
			}
			if cfg.Memory.Kind != "none" && cfg.Memory.Key != e.MemoryKey {
				t.Errorf("memory key: got %q want %q", cfg.Memory.Key, e.MemoryKey)
			}
			if cfg.Callback.ChatID != e.CallbackChatID || cfg.Callback.ReplyToMessageID != e.CallbackReply {
				t.Errorf("callback: got %+v want chat=%q reply=%q", cfg.Callback, e.CallbackChatID, e.CallbackReply)
			}
			if cfg.Request != e.Request {
				t.Errorf("request: got %q want %q", cfg.Request, e.Request)
			}
		})
	}
}

func TestLoadRejectsUnknownFieldsAndMissingTimeout(t *testing.T) {
	if _, err := Load([]byte(`{"agent":"x","backend":"claude","timeout_seconds":60,"bogus":1}`)); err == nil {
		t.Fatal("expected unknown-field error")
	}
	if _, err := Load([]byte(`{"agent":"x","backend":"claude"}`)); err == nil || !strings.Contains(err.Error(), "timeout_seconds") {
		t.Fatalf("expected timeout error, got %v", err)
	}
	cfg, err := Load([]byte(`{"agent":"x","backend":"claude","model":"default","effort":"default","timeout_seconds":60,"access":[],"prompt":{},"memory":{"kind":"none"},"callback":{"type":"telegram"},"request":"hi"}`))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Agent != "x" || cfg.TimeoutSeconds != 60 {
		t.Fatalf("unexpected config %+v", cfg)
	}
}

func TestParseDuration(t *testing.T) {
	cases := map[string]int{"30s": 30, "45m": 2700, "2h": 7200, "1d": 86400, "360m": 21600}
	for in, want := range cases {
		got, err := ParseDuration(in)
		if err != nil || got != want {
			t.Errorf("ParseDuration(%q) = %d,%v want %d", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "10", "m", "10w", "1800"} {
		if _, err := ParseDuration(bad); err == nil {
			t.Errorf("ParseDuration(%q) should fail", bad)
		}
	}
}
