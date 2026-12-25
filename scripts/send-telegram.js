const fs = require('fs');

const RESERVED_CHARS = /[_*[\]()~`>#+\-=|{}.!\\]/g;

function escapePlain(text) {
  return text.replace(RESERVED_CHARS, '\\$&');
}

function escapeCodeContent(text) {
  return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`');
}

// Matches a link URL, allowing one level of balanced parentheses inside it
// (e.g. `https://en.wikipedia.org/wiki/Function_(mathematics)`) while still
// stopping at the link's own closing `)`.
const LINK_URL = String.raw`(?:[^\s()]|\([^\s()]*\))*`;
const LINK_PATTERN = String.raw`\[[^\]]+\]\(${LINK_URL}\)`;

// Converts the small subset of Markdown Claude actually emits (**bold**,
// `code`, ```code blocks```, [text](url)) into Telegram MarkdownV2, escaping
// everything else so stray punctuation (periods, hyphens, underscores in
// snake_case, etc.) doesn't get misread as formatting.
function toTelegramMarkdownV2(text) {
  const tokenPattern = new RegExp(
    String.raw`\`\`\`[\s\S]*?\`\`\`|\`[^\`\n]+\`|\*\*[\s\S]+?\*\*|${LINK_PATTERN}`,
    'g'
  );
  let result = '';
  let lastIndex = 0;
  let match;

  while ((match = tokenPattern.exec(text)) !== null) {
    result += escapePlain(text.slice(lastIndex, match.index));
    result += convertToken(match[0]);
    lastIndex = match.index + match[0].length;
  }
  result += escapePlain(text.slice(lastIndex));
  return result;
}

function convertToken(token) {
  if (token.startsWith('```')) {
    return '```' + escapeCodeContent(token.slice(3, -3)) + '```';
  }
  if (token.startsWith('`')) {
    return '`' + escapeCodeContent(token.slice(1, -1)) + '`';
  }
  if (token.startsWith('**')) {
    return '*' + escapePlain(token.slice(2, -2)) + '*';
  }
  const linkMatch = token.match(new RegExp(String.raw`^\[([^\]]+)\]\((${LINK_URL})\)$`));
  const [, linkText, url] = linkMatch;
  const escapedUrl = url.replace(/\\/g, '\\\\').replace(/\)/g, '\\)');
  return '[' + escapePlain(linkText) + '](' + escapedUrl + ')';
}

// Overridable via env for tests; keeps a stalled connection from hanging the
// send and plain-text fallback indefinitely.
const REQUEST_TIMEOUT_MS = Number(process.env.TELEGRAM_REQUEST_TIMEOUT_MS) || 10_000;

// Overridable via env for tests. telegram-session.yml's "Run agent" step
// checks for this file after the agent exits to detect a forgotten/failed
// send and fall back to delivering the session's final answer itself
// (issue #201) — written on every successful send (including the plain-text
// fallback below) so that backstop doesn't fire on top of a send that
// already succeeded.
const SENT_SENTINEL_PATH = process.env.TELEGRAM_SENT_SENTINEL_PATH || '/tmp/telegram-sent';

// The sentinel also accumulates the text of every message sent, so a
// scheduled agent's report can be saved verbatim (save-agent-report.js).
function markSent(text = '') {
  try {
    fs.appendFileSync(SENT_SENTINEL_PATH, text ? `${text}\n\n` : '');
  } catch (err) {
    console.error(`Warning: could not write sentinel file ${SENT_SENTINEL_PATH}: ${err.message}`);
  }
}

// Telegram can return HTTP 200 with a body of { ok: false } for
// application-level errors (e.g. bad chat_id), so res.ok (HTTP status alone)
// isn't sufficient to confirm delivery before markSent().
function isTelegramOk(resText) {
  try {
    return JSON.parse(resText).ok === true;
  } catch {
    return false;
  }
}

async function postToTelegram(botToken, payload) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function sendTelegramMessage() {
  const botToken = process.env.TG_BOT_TOKEN;
  const chatId = process.env.CHAT_ID;
  const replyToMessageId = process.env.REPLY_TO_MESSAGE_ID;
  let messageText = process.env.MESSAGE_TEXT || process.argv[2];

  if (!botToken || !chatId) {
    console.error('Error: TG_BOT_TOKEN and CHAT_ID environment variables are required.');
    process.exit(1);
  }

  // If input is piped or passed via file
  if (!messageText && !process.stdin.isTTY) {
    messageText = fs.readFileSync(0, 'utf-8').trim();
  }

  if (!messageText) {
    console.error('Error: No message text provided via MESSAGE_TEXT, argument, or stdin.');
    process.exit(1);
  }

  let replyParameters;
  if (replyToMessageId) {
    // allow_sending_without_reply falls back to a plain send if the original
    // message was deleted mid-session, instead of failing the whole request.
    replyParameters = {
      message_id: Number(replyToMessageId),
      allow_sending_without_reply: true,
    };
  }

  const payload = {
    chat_id: chatId,
    text: toTelegramMarkdownV2(messageText),
    parse_mode: 'MarkdownV2',
  };
  if (replyParameters) {
    payload.reply_parameters = replyParameters;
  }

  const res = await postToTelegram(botToken, payload);
  const resText = await res.text();

  if (!res.ok || !isTelegramOk(resText)) {
    if (res.status === 400 && /can't parse entities/i.test(resText)) {
      // Converter missed an edge case — fall back to a plain send rather
      // than dropping the message.
      const plainPayload = { chat_id: chatId, text: messageText };
      if (replyParameters) {
        plainPayload.reply_parameters = replyParameters;
      }
      const plainRes = await postToTelegram(botToken, plainPayload);
      const plainText = await plainRes.text();
      if (plainRes.ok && isTelegramOk(plainText)) {
        markSent(messageText);
        console.log('Telegram message sent successfully (plain fallback).');
        return;
      }
      console.error(`Telegram send failed (${plainRes.status}):`, plainText);
      process.exit(1);
    }

    console.error(`Telegram send failed (${res.status}):`, resText);
    process.exit(1);
  }

  markSent(messageText);
  console.log('Telegram message sent successfully.');
}

sendTelegramMessage().catch(err => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
