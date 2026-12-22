// Package trigger parses coordinator trigger payloads into normalized trigger
// events. It duplicates (does not share) the Telegram branch of
// scripts/lib/agentic.js — eventFromTelegram + matchAgent's `telegram` case —
// so the binary has no Node dependency. Behavior must stay identical; fixture
// tests in testdata/ pin it.
package trigger

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// Event is a normalized trigger event (the Telegram kind only, for now).
type Event struct {
	Kind      string `json:"kind"`
	ChatID    string `json:"chat_id"`
	MessageID string `json:"message_id"`
	Body      string `json:"body"`
}

// Parsed is the outcome of matching an event against a trigger definition:
// the declared control params extracted from the text, and the cleaned
// request text with those tokens removed.
type Parsed struct {
	ChatID    string            `json:"chat_id"`
	MessageID string            `json:"message_id"`
	Params    map[string]string `json:"params"`
	Text      string            `json:"text"`
}

// telegramPayload covers both a Bot API `message` object and the worker's
// forwarded client_payload (same precedence as eventFromTelegram in
// scripts/lib/agentic.js: chat.id ?? chat_id, text || caption).
type telegramPayload struct {
	Chat *struct {
		ID json.Number `json:"id"`
	} `json:"chat"`
	ChatID    json.Number `json:"chat_id"`
	MessageID json.Number `json:"message_id"`
	Text      string      `json:"text"`
	Caption   string      `json:"caption"`
}

// FromTelegram normalizes a Telegram message JSON payload into an Event.
func FromTelegram(raw []byte) (Event, error) {
	var p telegramPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return Event{}, fmt.Errorf("invalid telegram payload: %w", err)
	}
	ev := Event{Kind: "telegram"}
	if p.Chat != nil && p.Chat.ID.String() != "" {
		ev.ChatID = p.Chat.ID.String()
	} else {
		ev.ChatID = p.ChatID.String()
	}
	ev.MessageID = p.MessageID.String()
	ev.Body = p.Text
	if ev.Body == "" {
		ev.Body = p.Caption
	}
	return ev, nil
}

// tokenRe matches a `key=value` control token anywhere in the text (same
// pattern as matchAgent's telegram case: /(?:^|\s)([a-z_]\w*)=(\S+)/gi).
// jsSpaceChars is JavaScript's \s set (Go's \s is ASCII-only, so a
// non-breaking space would not end a token).
const jsSpaceChars = `\t\n\x{0B}\f\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}`
const jsSpace = `[` + jsSpaceChars + `]`

var tokenRe = regexp.MustCompile(`(?i)(?:^|` + jsSpace + `)([a-z_]\w*)=((?:[^` + jsSpaceChars + `])+)`)

var collapseRe = regexp.MustCompile(jsSpace + `+`)

// Match extracts the declared `key=value` control tokens from anywhere in the
// event body (removing them from the request text), mirroring the telegram
// branch of matchAgent. `declared` maps param name -> type (string | integer
// | boolean); a token whose value fails coercion is dropped (not kept as
// text), exactly like coerceParam returning undefined.
func Match(ev Event, declared map[string]string) (Parsed, error) {
	if ev.Kind != "telegram" {
		return Parsed{}, fmt.Errorf("unsupported trigger kind %q", ev.Kind)
	}
	params := map[string]string{}
	for _, m := range tokenRe.FindAllStringSubmatch(ev.Body, -1) {
		key := strings.ToLower(m[1])
		typ, ok := declared[key]
		if !ok {
			continue
		}
		if v, ok := coerceParam(typ, m[2]); ok {
			params[key] = v
		}
	}
	text := ev.Body
	if len(declared) > 0 {
		names := make([]string, 0, len(declared))
		for k := range declared {
			names = append(names, regexp.QuoteMeta(k))
		}
		removeRe := regexp.MustCompile(`(?i)(?:^|` + jsSpace + `)(?:` + strings.Join(names, "|") + `)=[^` + jsSpaceChars + `]+`)
		text = removeRe.ReplaceAllString(text, " ")
	}
	text = strings.TrimSpace(collapseRe.ReplaceAllString(text, " "))
	return Parsed{ChatID: ev.ChatID, MessageID: ev.MessageID, Params: params, Text: text}, nil
}

var (
	intRe  = regexp.MustCompile(`^\d+$`)
	boolRe = regexp.MustCompile(`(?i)^(true|false)$`)
)

// coerceParam mirrors coerceParam in scripts/lib/agentic.js; values are kept
// as strings (the run-config consumer treats everything as text).
func coerceParam(typ, v string) (string, bool) {
	switch typ {
	case "integer":
		if !intRe.MatchString(v) {
			return "", false
		}
		n, err := strconv.Atoi(v)
		if err != nil {
			return "", false
		}
		return strconv.Itoa(n), true
	case "boolean":
		if !boolRe.MatchString(v) {
			return "", false
		}
		return strings.ToLower(v), true
	default:
		return v, true
	}
}
