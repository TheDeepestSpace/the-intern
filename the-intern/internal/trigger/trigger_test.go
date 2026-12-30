package trigger

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

// The fixtures are goldens generated from the source-of-truth JS
// implementation (matchAgent's telegram case in scripts/lib/agentic.js) so a
// drift between the binary and the existing flow fails here.
type fixture struct {
	Name    string          `json:"name"`
	Payload json.RawMessage `json:"payload"`
	Expect  struct {
		ChatID    string            `json:"chat_id"`
		MessageID string            `json:"message_id"`
		Params    map[string]string `json:"params"`
		Text      string            `json:"text"`
	} `json:"expect"`
}

// Declared params of the telegram agent in agentic.yaml.
var declared = map[string]string{"backend": "string", "model": "string", "effort": "string"}

func TestTelegramTriggerFixtures(t *testing.T) {
	raw, err := os.ReadFile("testdata/telegram.json")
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
			ev, err := FromTelegram(f.Payload)
			if err != nil {
				t.Fatal(err)
			}
			if ev.ChatID != f.Expect.ChatID {
				t.Errorf("chat_id: got %q want %q", ev.ChatID, f.Expect.ChatID)
			}
			if ev.MessageID != f.Expect.MessageID {
				t.Errorf("message_id: got %q want %q", ev.MessageID, f.Expect.MessageID)
			}
			p, err := Match(ev, declared)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(p.Params, f.Expect.Params) {
				t.Errorf("params: got %v want %v", p.Params, f.Expect.Params)
			}
			if p.Text != f.Expect.Text {
				t.Errorf("text: got %q want %q", p.Text, f.Expect.Text)
			}
		})
	}
}

func TestCoerceParam(t *testing.T) {
	cases := []struct {
		typ, in, out string
		ok           bool
	}{
		{"string", "anything", "anything", true},
		{"integer", "42", "42", true},
		{"integer", "4x", "", false},
		{"boolean", "TRUE", "true", true},
		{"boolean", "nope", "", false},
	}
	for _, c := range cases {
		got, ok := coerceParam(c.typ, c.in)
		if got != c.out || ok != c.ok {
			t.Errorf("coerceParam(%q, %q) = %q,%v want %q,%v", c.typ, c.in, got, ok, c.out, c.ok)
		}
	}
}

func TestMatchRejectsNonTelegram(t *testing.T) {
	if _, err := Match(Event{Kind: "comment"}, declared); err == nil {
		t.Fatal("expected error for non-telegram kind")
	}
}
