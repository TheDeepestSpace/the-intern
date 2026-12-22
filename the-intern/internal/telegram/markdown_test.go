package telegram

import (
	"encoding/json"
	"os"
	"testing"
)

// Goldens generated from scripts/send-telegram.js's toTelegramMarkdownV2 —
// the conversion must stay byte-identical to the JS implementation.
func TestToMarkdownV2Goldens(t *testing.T) {
	raw, err := os.ReadFile("testdata/markdown.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name   string `json:"name"`
		Input  string `json:"input"`
		Expect string `json:"expect"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			if got := ToMarkdownV2(c.Input); got != c.Expect {
				t.Errorf("got  %q\nwant %q", got, c.Expect)
			}
		})
	}
}
