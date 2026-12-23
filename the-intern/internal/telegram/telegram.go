// Package telegram is the reply/callback channel: a port of
// scripts/send-telegram.js and scripts/react-telegram.js.
package telegram

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

// DefaultSentinel matches scripts/send-telegram.js: written on every
// successful send so the coordinator's fallback-send check knows a reply
// already reached the user.
const DefaultSentinel = "/tmp/telegram-sent"

// Client talks to the Telegram Bot API. BaseURL is overridable for tests.
type Client struct {
	Token    string
	BaseURL  string
	Timeout  time.Duration
	Sentinel string
}

func NewClient(token string) *Client {
	return &Client{
		Token:    token,
		BaseURL:  "https://api.telegram.org",
		Timeout:  10 * time.Second,
		Sentinel: DefaultSentinel,
	}
}

type apiResult struct {
	OK          bool   `json:"ok"`
	Description string `json:"description"`
}

func (c *Client) post(method string, payload any) (int, []byte, error) {
	body, err := json.Marshal(payload)
	if err != nil {
		return 0, nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), c.Timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		fmt.Sprintf("%s/bot%s/%s", c.BaseURL, c.Token, method), bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		// Go's transport errors embed the request URL, which carries the token.
		msg := err.Error()
		if c.Token != "" {
			msg = strings.ReplaceAll(msg, c.Token, "***")
		}
		return 0, nil, errors.New(msg)
	}
	defer res.Body.Close()
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(res.Body)
	return res.StatusCode, buf.Bytes(), nil
}

// telegramOK: Telegram can return HTTP 200 with { ok: false } for
// application-level errors, so the HTTP status alone doesn't confirm delivery.
func telegramOK(body []byte) bool {
	var r apiResult
	return json.Unmarshal(body, &r) == nil && r.OK
}

func (c *Client) markSent() {
	if c.Sentinel == "" {
		return
	}
	if err := os.WriteFile(c.Sentinel, nil, 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "warning: could not write sentinel %s: %v\n", c.Sentinel, err)
	}
}

// Send delivers text to chatID, converted to MarkdownV2 with a plain-text
// fallback when the converter misses an entity edge case (same recovery as
// send-telegram.js). replyTo, when non-empty, becomes reply_parameters with
// allow_sending_without_reply.
func (c *Client) Send(chatID, replyTo, text string) error {
	if c.Token == "" || chatID == "" {
		return fmt.Errorf("telegram send needs a bot token and a chat id")
	}
	if text == "" {
		return fmt.Errorf("telegram send needs message text")
	}
	payload := map[string]any{
		"chat_id":    chatID,
		"text":       ToMarkdownV2(text),
		"parse_mode": "MarkdownV2",
	}
	if replyTo != "" {
		n, err := strconv.Atoi(replyTo)
		if err != nil {
			return fmt.Errorf("invalid reply_to_message_id %q", replyTo)
		}
		payload["reply_parameters"] = map[string]any{
			"message_id":                  n,
			"allow_sending_without_reply": true,
		}
	}
	status, body, err := c.post("sendMessage", payload)
	if err != nil {
		return err
	}
	if status == http.StatusOK && telegramOK(body) {
		c.markSent()
		return nil
	}
	var r apiResult
	_ = json.Unmarshal(body, &r)
	if status == http.StatusBadRequest && containsFold(r.Description, "can't parse entities") {
		plain := map[string]any{"chat_id": chatID, "text": text}
		if rp, ok := payload["reply_parameters"]; ok {
			plain["reply_parameters"] = rp
		}
		status, body, err = c.post("sendMessage", plain)
		if err != nil {
			return err
		}
		if status == http.StatusOK && telegramOK(body) {
			c.markSent()
			return nil
		}
	}
	return fmt.Errorf("telegram send failed (%d): %s", status, body)
}

// React sets an emoji reaction on a message. Best-effort by contract (like
// react-telegram.js): callers log the error and move on.
func (c *Client) React(chatID, messageID, emoji string) error {
	if c.Token == "" || chatID == "" || messageID == "" {
		return fmt.Errorf("telegram react needs a bot token, chat id and message id")
	}
	if emoji == "" {
		emoji = "👀"
	}
	n, err := strconv.Atoi(messageID)
	if err != nil {
		return fmt.Errorf("invalid message id %q", messageID)
	}
	status, body, err := c.post("setMessageReaction", map[string]any{
		"chat_id":    chatID,
		"message_id": n,
		"reaction":   []map[string]string{{"type": "emoji", "emoji": emoji}},
	})
	if err != nil {
		return err
	}
	if status != http.StatusOK || !telegramOK(body) {
		return fmt.Errorf("telegram reaction failed (%d): %s", status, body)
	}
	return nil
}

func containsFold(s, sub string) bool {
	return len(sub) <= len(s) && bytes.Contains(bytes.ToLower([]byte(s)), bytes.ToLower([]byte(sub)))
}
