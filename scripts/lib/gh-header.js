// Rewrites `gh` argv so every comment/review body an agent posts carries the
// backend/model header (see comment-header.js). Pure: file/stdin access goes
// through the injected `io`, so the argument parsing is unit-testable.
//
// Covered: `gh issue comment`, `gh pr comment`, `gh pr review` (--body,
// --body-file) and `gh api` POST/PATCH/PUT to comment / review / reply
// endpoints (-f/-F body=..., body=@file, --input). Everything else passes
// through untouched, as do bodies that start with an @-mention (bot commands
// such as `@dependabot rebase` or `@the-intern-bot ...`) so triggers parse.
const { withHeader } = require('./comment-header.js');

const COMMENT_CMDS = [['issue', 'comment'], ['pr', 'comment'], ['pr', 'review']];
// .../issues/N/comments, .../issues/comments/ID, .../pulls/N/comments,
// .../pulls/comments/ID, .../pulls/N/comments/ID/replies, .../pulls/N/reviews,
// .../pulls/N/reviews/ID, .../pulls/N/reviews/ID/events, commit comments.
const API_ENDPOINT_RE = /\/(?:comments(?:\/[^/]+)?|reviews(?:\/[^/]+(?:\/events)?)?|replies)\/?$|\/comments\/[^/]+\/replies\/?$/;
const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT']);

// A bot command / dispatch line: first non-space char is an @-mention.
const isTrigger = (body) => /^\s*@[\w-]/.test(String(body ?? ''));
const stamp = (body, meta) => (isTrigger(body) ? body : withHeader(body, meta));

// Splits "--flag=value" into [flag, value]; plain tokens return [token, undefined].
function splitFlag(tok) {
  if (tok.startsWith('--')) {
    const i = tok.indexOf('=');
    if (i > 0) return [tok.slice(0, i), tok.slice(i + 1)];
  }
  return [tok, undefined];
}

function rewriteCommentCmd(args, start, meta, io) {
  const out = args.slice(0, start);
  for (let i = start; i < args.length; i++) {
    const [flag, inline] = splitFlag(args[i]);
    const isBody = flag === '--body' || flag === '-b';
    const isFile = flag === '--body-file' || flag === '-F';
    if (!isBody && !isFile) { out.push(args[i]); continue; }
    const hasInline = inline !== undefined;
    const value = hasInline ? inline : args[++i];
    if (value === undefined) { out.push(args[i]); continue; }
    if (isBody) {
      out.push('--body', stamp(value, meta));
    } else {
      const text = io.readFile(value);
      out.push('--body', stamp(text, meta)); // file/stdin -> inline body (stdin is consumed)
    }
  }
  return out;
}

function rewriteApi(args, meta, io) {
  let method = null;
  let endpoint = null;
  let hasFields = false;
  let inputIdx = -1;
  let inputPath = null;
  const bodyFields = []; // { idx, span, flag, raw }
  for (let i = 1; i < args.length; i++) {
    const [flag, inline] = splitFlag(args[i]);
    const val = () => (inline !== undefined ? inline : args[i + 1]);
    const adv = inline !== undefined ? 0 : 1;
    if (flag === '-X' || flag === '--method') { method = String(val()).toUpperCase(); i += adv; continue; }
    if (flag === '--input') { inputIdx = i; inputPath = val(); i += adv; continue; }
    if (['-f', '--raw-field', '-F', '--field'].includes(flag)) {
      hasFields = true;
      const v = val();
      const m = /^body=([\s\S]*)$/.exec(v ?? '');
      if (m) bodyFields.push({ idx: i, span: 1 + adv, flag, inline: inline !== undefined, raw: m[1] });
      i += adv;
      continue;
    }
    if (['-H', '--header', '-q', '--jq', '-t', '--template', '--cache', '--hostname', '-p', '--preview'].includes(flag)) { i += adv; continue; }
    if (!flag.startsWith('-') && endpoint === null) endpoint = flag;
  }
  if (!endpoint || !API_ENDPOINT_RE.test(endpoint.split('?')[0])) return args;
  const effective = method || (hasFields || inputIdx >= 0 ? 'POST' : 'GET');
  if (!WRITE_METHODS.has(effective)) return args;

  const out = args.slice();
  if (inputIdx >= 0) {
    let json;
    try { json = JSON.parse(io.readFile(inputPath)); } catch { return args; }
    if (!json || typeof json !== 'object' || Array.isArray(json) || typeof json.body !== 'string') return args;
    if (isTrigger(json.body)) return args;
    json.body = withHeader(json.body, meta);
    const file = io.writeTemp(JSON.stringify(json));
    // Replace the --input value (either "--input=x" or "--input x").
    if (args[inputIdx].includes('=') && args[inputIdx].startsWith('--')) out[inputIdx] = `--input=${file}`;
    else out[inputIdx + 1] = file;
    return out;
  }
  // Rewrite back-to-front so splice indices stay valid.
  for (const f of bodyFields.reverse()) {
    let text = f.raw;
    if ((f.flag === '-F' || f.flag === '--field') && text.startsWith('@')) text = io.readFile(text.slice(1));
    if (isTrigger(text)) continue;
    out.splice(f.idx, f.span, '-f', `body=${withHeader(text, meta)}`);
  }
  return out;
}

// Returns the (possibly rewritten) argv for `gh`.
function rewriteGhArgs(args, meta, io) {
  if (!Array.isArray(args) || args.length < 2) return args;
  if (args[0] === 'api') return rewriteApi(args, meta, io);
  if (COMMENT_CMDS.some(([a, b]) => args[0] === a && args[1] === b)) return rewriteCommentCmd(args, 2, meta, io);
  return args;
}

module.exports = { rewriteGhArgs, isTrigger };
