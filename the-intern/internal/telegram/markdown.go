package telegram

import (
	"regexp"
	"strings"
)

// Port of scripts/send-telegram.js's MarkdownV2 conversion: the small subset
// of Markdown the agent actually emits (**bold**, `code`, ```blocks```,
// [text](url)) becomes Telegram MarkdownV2; everything else is escaped so
// stray punctuation isn't misread as formatting. Behavior is pinned by golden
// tests generated from the JS implementation.

var reservedRe = regexp.MustCompile("[_*\\[\\]()~`>#+\\-=|{}.!\\\\]")

func escapePlain(text string) string {
	return reservedRe.ReplaceAllString(text, `\$0`)
}

func escapeCodeContent(text string) string {
	text = strings.ReplaceAll(text, `\`, `\\`)
	return strings.ReplaceAll(text, "`", "\\`")
}

// linkURL allows one level of balanced parentheses inside the URL while still
// stopping at the link's own closing `)`.
const linkURL = `(?:[^\s()]|\([^\s()]*\))*`
const linkPattern = `\[[^\]]+\]\(` + linkURL + `\)`

var tokenRe = regexp.MustCompile("(?s)```.*?```|`[^`\n]+`|\\*\\*.+?\\*\\*|" + linkPattern)
var linkRe = regexp.MustCompile(`^\[([^\]]+)\]\((` + linkURL + `)\)$`)

// ToMarkdownV2 converts agent output to Telegram MarkdownV2.
func ToMarkdownV2(text string) string {
	var b strings.Builder
	last := 0
	for _, loc := range tokenRe.FindAllStringIndex(text, -1) {
		b.WriteString(escapePlain(text[last:loc[0]]))
		b.WriteString(convertToken(text[loc[0]:loc[1]]))
		last = loc[1]
	}
	b.WriteString(escapePlain(text[last:]))
	return b.String()
}

func convertToken(token string) string {
	switch {
	case strings.HasPrefix(token, "```"):
		return "```" + escapeCodeContent(token[3:len(token)-3]) + "```"
	case strings.HasPrefix(token, "`"):
		return "`" + escapeCodeContent(token[1:len(token)-1]) + "`"
	case strings.HasPrefix(token, "**"):
		return "*" + escapePlain(token[2:len(token)-2]) + "*"
	}
	m := linkRe.FindStringSubmatch(token)
	url := strings.ReplaceAll(m[2], `\`, `\\`)
	url = strings.ReplaceAll(url, `)`, `\)`)
	return "[" + escapePlain(m[1]) + "](" + url + ")"
}
