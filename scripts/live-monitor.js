// Live agent activity stream for dispatcher runs (issue #415). Tails the
// running agent's transcript (Claude: ~/.claude/projects/**/*.jsonl incl.
// subagents/; Codex: the `codex exec --json` event stream) and pushes compact,
// redacted events to the private Actions dashboard, since GitHub's job-logs
// endpoint 404s while a job is running. Wire contract: docs/live-monitor.md.
//
// Runs as the job's own (root) user in the background, like
// refresh-gh-token.js, so the OIDC request credentials and the dashboard run
// token never reach the agent user. Killed (SIGTERM) when the agent exits, which
// triggers one final read + flush.
//
// Content policy (owner decision on #415): only tool names, the tool's short
// `description`, and thinking/assistant-text summaries. Never raw commands,
// args, or output. Every string is redacted before it is truncated, and
// nothing leaves the runner unredacted.
//
// No-op safe: with DASHBOARD_INGEST_URL unset (and LIVE_MONITOR_LOCAL unset)
// it exits immediately. Any network failure is logged once and the sink is
// dropped or disabled; this process never fails the job or blocks the agent.
const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { redactSecrets } = require('./manage-run-log.js');

const SUMMARY_MAX = 200;
const NAME_MAX = 64;
const FLUSH_INTERVAL_MS = 2000;
const POLL_INTERVAL_MS = 1000;
const MAX_QUEUE = 200;
const MAX_BATCH = 50;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_CONSECUTIVE_FAILURES = 5;
// Per-file read cap per poll and the longest line we'll buffer; a bigger line
// (e.g. a huge tool_result) is skipped, never parsed.
const MAX_READ_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;

// Extra shapes on top of manage-run-log.js's TOKEN_PATTERNS: generic
// key=value / "key": "value" secrets and long opaque blobs, which are never
// useful in a one-line activity summary anyway.
const EXTRA_PATTERNS = [
  // Quoted values run to the closing quote (any content, incl. spaces); unquoted stop at whitespace.
  [/\b([A-Za-z0-9_]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|credentials?))(["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"',;]+)/gi, '$1$2***'],
  [/\bhttps?:\/\/[^\s/:@]+:[^\s/@]+@/gi, 'https://***@'],
  // No `/` in the class so long file paths stay readable.
  [/\b[A-Za-z0-9+_-]{40,}={0,2}/g, '***'],
];

function redact(text, env = process.env) {
  let out = redactSecrets(String(text), env);
  for (const [re, rep] of EXTRA_PATTERNS) out = out.replace(re, rep);
  return out;
}

// Collapse whitespace, redact the whole string, then cut — redacting first
// means a secret can't survive as a partial prefix at the cut.
function clip(text, max = SUMMARY_MAX, env = process.env) {
  if (text === undefined || text === null) return '';
  const one = redact(String(text), env).replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function toolEvent(name, summary, extra, env) {
  return { type: 'tool', name: clip(name || 'tool', NAME_MAX, env), summary: clip(summary || '', SUMMARY_MAX, env), ...extra };
}

// --- Claude transcript ------------------------------------------------------

// Only the tool's own short human-readable description, never its arguments.
function claudeToolSummary(input) {
  if (!input || typeof input !== 'object') return '';
  if (typeof input.description === 'string') return input.description;
  return '';
}

// One parsed transcript line -> zero or more events. `source` is 'main' or
// 'subagent'.
function parseClaudeEntry(entry, { source = 'main', env = process.env } = {}) {
  if (!entry || typeof entry !== 'object' || entry.type !== 'assistant') return [];
  const content = entry.message && entry.message.content;
  if (!Array.isArray(content)) return [];
  const extra = source === 'main' ? {} : { source };
  const events = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
      events.push({ type: 'thinking', text: clip(block.thinking, SUMMARY_MAX, env), ...extra });
    } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      // Latest assistant text stands in when thinking is omitted/redacted.
      events.push({ type: 'thinking', text: clip(block.text, SUMMARY_MAX, env), ...extra });
    } else if (block.type === 'tool_use') {
      events.push(toolEvent(block.name, claudeToolSummary(block.input), extra, env));
    }
  }
  return events;
}

// --- Codex JSONL ------------------------------------------------------------

function createCodexParser({ env = process.env } = {}) {
  const started = new Set();
  function toolFor(item) {
    switch (item.type) {
      case 'command_execution': return toolEvent('shell', '', {}, env);
      case 'mcp_tool_call': return toolEvent([item.server, item.tool].filter(Boolean).join('.') || 'mcp', '', {}, env);
      case 'file_change': {
        const n = Array.isArray(item.changes) ? item.changes.length : 0;
        return toolEvent('file_change', n ? `${n} file${n === 1 ? '' : 's'}` : '', {}, env);
      }
      case 'web_search': return toolEvent('web_search', '', {}, env);
      case 'todo_list': return toolEvent('todo_list', '', {}, env);
      default: return null;
    }
  }
  return function parseCodexEvent(evt) {
    if (!evt || typeof evt !== 'object' || !evt.item || typeof evt.item !== 'object') return [];
    const item = evt.item;
    if (evt.type === 'item.started') {
      const t = toolFor(item);
      if (!t) return [];
      if (item.id) started.add(item.id);
      return [t];
    }
    if (evt.type === 'item.completed') {
      if ((item.type === 'reasoning' || item.type === 'agent_message') && typeof item.text === 'string' && item.text.trim()) {
        return [{ type: 'thinking', text: clip(item.text, SUMMARY_MAX, env) }];
      }
      // Items with no item.started (e.g. file_change) surface on completion.
      if (item.id && started.has(item.id)) { started.delete(item.id); return []; }
      const t = toolFor(item);
      return t ? [t] : [];
    }
    return [];
  };
}

// --- Tailing ----------------------------------------------------------------

// Opens without following a final-component symlink and, when `expectedUid` is
// set, refuses files not owned by that uid: the agent user controls these
// directories and must not be able to point this root process at root-owned
// files (hardlinks/symlinks to secrets).
function openSafe(file, expectedUid) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (expectedUid !== undefined && st.uid !== expectedUid)) {
      fs.closeSync(fd);
      return null;
    }
    return { fd, size: st.size };
  } catch {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    return null;
  }
}

function createTailer({ expectedUid } = {}) {
  const state = new Map(); // file -> { offset, partial, skipping, decoder }
  return function readNewLines(file) {
    const s = state.get(file) || { offset: 0, partial: '', skipping: false, decoder: new StringDecoder('utf8') };
    state.set(file, s);
    const h = openSafe(file, expectedUid);
    if (!h) return [];
    const lines = [];
    try {
      if (h.size < s.offset) { s.offset = 0; s.partial = ''; s.skipping = false; s.decoder = new StringDecoder('utf8'); } // truncated
      const len = Math.min(h.size - s.offset, MAX_READ_BYTES);
      if (len <= 0) return [];
      const buf = Buffer.alloc(len);
      const n = fs.readSync(h.fd, buf, 0, len, s.offset);
      s.offset += n;
      const parts = (s.partial + s.decoder.write(buf.subarray(0, n))).split('\n');
      s.partial = parts.pop();
      for (const p of parts) {
        if (s.skipping) { s.skipping = false; continue; }
        if (p.trim()) lines.push(p);
      }
      if (Buffer.byteLength(s.partial) > MAX_LINE_BYTES) { s.partial = ''; s.skipping = true; }
    } catch {
      // best-effort
    } finally {
      try { fs.closeSync(h.fd); } catch { /* ignore */ }
    }
    return lines;
  };
}

// Every *.jsonl under projectsDir, without following symlinked directories.
function listClaudeTranscripts(projectsDir) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
    }
  };
  try {
    if (fs.lstatSync(projectsDir).isDirectory()) walk(projectsDir, 0);
  } catch { /* not there yet */ }
  return out.sort();
}

function createSource({ backend, projectsDir, codexEventsFile, expectedUid, env = process.env }) {
  const readNewLines = createTailer({ expectedUid });
  if (backend === 'codex') {
    const parse = createCodexParser({ env });
    return () => {
      const events = [];
      for (const line of readNewLines(codexEventsFile)) {
        let evt;
        try { evt = JSON.parse(line); } catch { continue; }
        events.push(...parse(evt));
      }
      return events;
    };
  }
  return () => {
    const events = [];
    for (const file of listClaudeTranscripts(projectsDir)) {
      const source = file.split(path.sep).includes('subagents') ? 'subagent' : 'main';
      for (const line of readNewLines(file)) {
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        events.push(...parseClaudeEntry(entry, { source, env }));
      }
    }
    return events;
  };
}

// --- Batching ---------------------------------------------------------------

function createQueue({ maxQueue = MAX_QUEUE, maxBatch = MAX_BATCH, now = () => Date.now() } = {}) {
  let items = [];
  let dropped = 0;
  return {
    push(events) {
      for (const e of events) items.push({ ts: new Date(now()).toISOString(), ...e });
      if (items.length > maxQueue) {
        dropped += items.length - maxQueue;
        items = items.slice(items.length - maxQueue); // keep the newest
      }
    },
    take() {
      const batch = items.slice(0, maxBatch);
      items = items.slice(batch.length);
      const d = dropped;
      dropped = 0;
      return { events: batch, dropped: d };
    },
    get size() { return items.length; },
  };
}

// --- Sinks ------------------------------------------------------------------

function withTimeout(ms) {
  return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;
}

async function fetchOidcToken(env, audience, fetchImpl) {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new Error('GitHub OIDC is unavailable (job needs `permissions: id-token: write`)');
  }
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', audience);
  const res = await fetchImpl(url.toString(), {
    headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
    signal: withTimeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OIDC token request failed (${res.status})`);
  const { value } = await res.json();
  if (!value) throw new Error('OIDC response had no token');
  return value;
}

// POSTs batches to the dashboard. Auth: OIDC JWT -> POST /ingest/auth ->
// short-lived run token -> POST /ingest/<run_id>. Never throws; every
// failure is logged once and then the batch is dropped. Auth failures, or
// MAX_CONSECUTIVE_FAILURES batch failures in a row, disable the sink.
function createHttpSink({ env = process.env, fetchImpl = fetch, log = console.log } = {}) {
  const base = String(env.DASHBOARD_INGEST_URL).replace(/\/+$/, '');
  const url = new URL(base);
  // Both the OIDC JWT and the run token travel to this URL.
  if (url.protocol !== 'https:') throw new Error('DASHBOARD_INGEST_URL must use https');
  const audience = env.DASHBOARD_OIDC_AUDIENCE || url.origin;
  const runId = String(env.GITHUB_RUN_ID || '');
  const runAttempt = String(env.GITHUB_RUN_ATTEMPT || '1');
  let token = null;
  let expiresAt = 0;
  let disabled = false;
  let failures = 0;
  let warned = false;
  let reauthed = false;
  let seq = 0;
  const warnOnce = (msg) => {
    if (warned) return;
    warned = true;
    log(`::warning::live-monitor: ${redact(msg, env)} (continuing without live monitor)`);
  };

  async function auth() {
    const jwt = await fetchOidcToken(env, audience, fetchImpl);
    const res = await fetchImpl(`${base}/ingest/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt}` },
      body: JSON.stringify({ run_id: runId, run_attempt: runAttempt }),
      signal: withTimeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`ingest auth failed (${res.status})`);
    const data = await res.json();
    if (!data || typeof data.token !== 'string' || !data.token) throw new Error('ingest auth returned no token');
    token = data.token;
    const exp = Date.parse(data.expires_at || '');
    expiresAt = Number.isFinite(exp) ? exp : Date.now() + 10 * 60 * 1000;
  }

  async function send(batch) {
    if (disabled) return false;
    try {
      if (!token || Date.now() > expiresAt - 30000) await auth();
    } catch (err) {
      disabled = true;
      warnOnce(err.message);
      return false;
    }
    const body = JSON.stringify({ run_id: runId, run_attempt: runAttempt, repository: env.GITHUB_REPOSITORY || '', seq: seq++, dropped: batch.dropped, events: batch.events });
    try {
      const res = await fetchImpl(`${base}/ingest/${encodeURIComponent(runId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body,
        signal: withTimeout(REQUEST_TIMEOUT_MS),
      });
      if (res.status === 401 && !reauthed) {
        // One re-auth per process: the run token may have been revoked/expired early.
        reauthed = true;
        token = null;
        return send(batch);
      }
      if (!res.ok) throw new Error(`ingest POST failed (${res.status})`);
      failures = 0;
      return true;
    } catch (err) {
      failures++;
      warnOnce(err.message);
      if (failures >= MAX_CONSECUTIVE_FAILURES) disabled = true;
      return false;
    }
  }
  return { send, get disabled() { return disabled; } };
}

// LIVE_MONITOR_LOCAL=1: append each batch's events as JSONL to a root-owned
// file, for testing without the dashboard.
function createFileSink(file) {
  return {
    async send(batch) {
      try {
        const lines = batch.events.map(e => JSON.stringify(e));
        if (batch.dropped) lines.push(JSON.stringify({ type: 'dropped', count: batch.dropped }));
        if (lines.length) fs.appendFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
        return true;
      } catch {
        return false;
      }
    },
    disabled: false,
  };
}

// --- Monitor ----------------------------------------------------------------

function createMonitor({ source, sinks, queue = createQueue() }) {
  let inFlight = null;
  function poll() {
    try { queue.push(source()); } catch { /* best-effort */ }
  }
  // At most one request in flight; a tick that finds one running skips
  // (events keep queueing, oldest dropped past MAX_QUEUE).
  function flush() {
    if (inFlight) return inFlight;
    const live = sinks.filter(s => !s.disabled);
    if (!queue.size || !live.length) return Promise.resolve();
    const batch = queue.take();
    inFlight = Promise.all(live.map(s => s.send(batch).catch(() => false)))
      .finally(() => { inFlight = null; });
    return inFlight;
  }
  async function drain(maxRounds = 5) {
    if (inFlight) await inFlight;
    for (let i = 0; i < maxRounds && queue.size; i++) await flush();
  }
  return { poll, flush, drain, queue };
}

function resolveConfig(env = process.env) {
  const remote = !!(env.DASHBOARD_INGEST_URL && env.DASHBOARD_INGEST_URL.trim());
  const local = env.LIVE_MONITOR_LOCAL === '1';
  const agentHome = env.AGENT_HOME || '/home/agent';
  return {
    remote,
    local,
    localFile: env.LIVE_MONITOR_LOCAL_FILE || '/var/log/live-monitor.jsonl',
    backend: env.BACKEND === 'codex' ? 'codex' : 'claude',
    projectsDir: env.LIVE_MONITOR_CLAUDE_PROJECTS_DIR || `${agentHome}/.claude/projects`,
    codexEventsFile: env.LIVE_MONITOR_CODEX_EVENTS_FILE || '/tmp/codex-events.jsonl',
    agentHome,
  };
}

function buildSinks(config, { env = process.env, fetchImpl = fetch, log = console.log } = {}) {
  const sinks = [];
  if (config.remote) {
    try {
      sinks.push(createHttpSink({ env, fetchImpl, log }));
    } catch (err) {
      log(`::warning::live-monitor: invalid DASHBOARD_INGEST_URL (${redact(err.message, env)}); continuing without live monitor`);
    }
  }
  if (config.local) sinks.push(createFileSink(config.localFile));
  return sinks;
}

async function main({ env = process.env, fetchImpl = fetch, log = console.log, pollMs = POLL_INTERVAL_MS, flushMs = FLUSH_INTERVAL_MS } = {}) {
  const config = resolveConfig(env);
  const sinks = buildSinks(config, { env, fetchImpl, log });
  if (!sinks.length) {
    log('live-monitor: DASHBOARD_INGEST_URL unset; not streaming.');
    return null;
  }
  let expectedUid;
  try { expectedUid = fs.statSync(config.agentHome).uid; } catch { /* no agent home: no uid check */ }
  const source = createSource({ ...config, expectedUid, env });
  const monitor = createMonitor({ source, sinks });
  monitor.queue.push([{ type: 'status', status: 'started', backend: config.backend }]);
  const pollTimer = setInterval(monitor.poll, pollMs);
  const flushTimer = setInterval(monitor.flush, flushMs);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(pollTimer);
    clearInterval(flushTimer);
    monitor.poll();
    monitor.queue.push([{ type: 'status', status: 'finished' }]);
    const hardStop = setTimeout(() => process.exit(0), REQUEST_TIMEOUT_MS * 2);
    hardStop.unref();
    await monitor.drain();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  return { monitor, stop };
}

module.exports = {
  redact,
  clip,
  parseClaudeEntry,
  createCodexParser,
  createTailer,
  listClaudeTranscripts,
  createSource,
  createQueue,
  createHttpSink,
  createFileSink,
  createMonitor,
  resolveConfig,
  buildSinks,
  main,
  SUMMARY_MAX,
  MAX_QUEUE,
  MAX_BATCH,
};

if (require.main === module) {
  main().catch((err) => {
    // Never fail the job.
    console.log(`::warning::live-monitor crashed: ${redact(err && err.message)}`);
  });
}
