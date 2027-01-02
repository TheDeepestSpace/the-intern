import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  redact, clip, parseClaudeEntry, createCodexParser, createTailer, createSource,
  createQueue, createHttpSink, createFileSink, createMonitor, buildSinks, resolveConfig, main,
  SUMMARY_MAX,
} from '../live-monitor.js';

const ENV = { GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', GITHUB_REPOSITORY: 'o/r' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'live-monitor-'));

describe('redaction and caps', () => {
  it('redacts known tokens, env secret values and key=value secrets', () => {
    const env = { MY_TOKEN: 'supersecretvalue123' };
    const out = redact('ghp_abcdefghijklmnopqrstuvwxyz0123 then supersecretvalue123 and password=hunter2hunter2', env);
    expect(out).not.toContain('ghp_');
    expect(out).not.toContain('supersecretvalue123');
    expect(out).not.toContain('hunter2');
  });

  it('fully redacts quoted multi-word secrets (shell and JSON)', () => {
    for (const t of ['password="correct horse battery staple"', "api_key='correct horse battery'", '{"api_key": "correct horse battery staple"}']) {
      const out = redact(t, {});
      expect(out).toContain('***');
      expect(out).not.toMatch(/horse|battery|staple/);
    }
  });

  it('redacts before truncating so no secret prefix survives the cut', () => {
    const secret = `ghp_${'a'.repeat(36)}`;
    const text = `${'x '.repeat(95)}${secret}`;
    expect(clip(text, SUMMARY_MAX, {})).not.toContain('ghp_');
  });

  it('caps at SUMMARY_MAX and collapses whitespace', () => {
    const out = clip(`a\n\n${'word '.repeat(100)}`, SUMMARY_MAX, {});
    expect(out.length).toBe(SUMMARY_MAX);
    expect(out.startsWith('a word word')).toBe(true);
    expect(out.endsWith('…')).toBe(true);
  });

  it('keeps long file paths readable', () => {
    expect(redact('/home/dev/project/src/components/very/long/path/file.js', {})).toContain('components/very');
  });
});

describe('parseClaudeEntry', () => {
  const entry = (content) => ({ type: 'assistant', message: { content } });

  it('emits thinking, assistant text and tool name + description only', () => {
    const events = parseClaudeEntry(entry([
      { type: 'thinking', thinking: 'Plan the change' },
      { type: 'text', text: 'Looking at the file' },
      { type: 'tool_use', name: 'Bash', input: { command: 'cat /etc/secret-file', description: 'Show config' } },
      { type: 'tool_use', name: 'Read', input: { file_path: '/etc/shadow' } },
    ]), { env: {} });
    expect(events).toEqual([
      { type: 'thinking', text: 'Plan the change' },
      { type: 'thinking', text: 'Looking at the file' },
      { type: 'tool', name: 'Bash', summary: 'Show config' },
      { type: 'tool', name: 'Read', summary: '' },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/secret-file|shadow/);
  });

  it('skips empty thinking, non-assistant entries and tool results', () => {
    expect(parseClaudeEntry(entry([{ type: 'thinking', thinking: '', signature: 'x' }]))).toEqual([]);
    expect(parseClaudeEntry({ type: 'user', message: { content: [{ type: 'tool_result', content: 'output' }] } })).toEqual([]);
    expect(parseClaudeEntry(null)).toEqual([]);
  });

  it('tags subagent events', () => {
    expect(parseClaudeEntry(entry([{ type: 'text', text: 'hi' }]), { source: 'subagent', env: {} }))
      .toEqual([{ type: 'thinking', text: 'hi', source: 'subagent' }]);
  });
});

describe('codex parser', () => {
  it('maps items to events without raw commands or output', () => {
    const parse = createCodexParser({ env: {} });
    const all = [
      { type: 'thread.started', thread_id: 't' },
      { type: 'item.started', item: { id: '1', type: 'command_execution', command: 'cat secret.txt', status: 'in_progress' } },
      { type: 'item.completed', item: { id: '1', type: 'command_execution', command: 'cat secret.txt', aggregated_output: 'SECRET' } },
      { type: 'item.completed', item: { id: '2', type: 'reasoning', text: 'Thinking hard' } },
      { type: 'item.completed', item: { id: '3', type: 'file_change', changes: [{ path: 'a' }, { path: 'b' }] } },
      { type: 'item.started', item: { id: '4', type: 'mcp_tool_call', server: 'gh', tool: 'search' } },
      { type: 'item.completed', item: { id: '5', type: 'agent_message', text: 'Done' } },
    ].flatMap(parse);
    expect(all).toEqual([
      { type: 'tool', name: 'shell', summary: '' },
      { type: 'thinking', text: 'Thinking hard' },
      { type: 'tool', name: 'file_change', summary: '2 files' },
      { type: 'tool', name: 'gh.search', summary: '' },
      { type: 'thinking', text: 'Done' },
    ]);
    expect(JSON.stringify(all)).not.toMatch(/secret|SECRET/);
  });
});

describe('tailing', () => {
  it('reads only new complete lines and buffers partial ones', () => {
    const dir = tmp();
    const f = path.join(dir, 'a.jsonl');
    const read = createTailer();
    expect(read(f)).toEqual([]);
    fs.writeFileSync(f, 'one\ntw');
    expect(read(f)).toEqual(['one']);
    fs.appendFileSync(f, 'o\nthree\n');
    expect(read(f)).toEqual(['two', 'three']);
    expect(read(f)).toEqual([]);
  });

  it('does not follow symlinks and enforces the expected owner uid', () => {
    const dir = tmp();
    const real = path.join(dir, 'real.txt');
    fs.writeFileSync(real, 'secret\n');
    const link = path.join(dir, 'link.jsonl');
    fs.symlinkSync(real, link);
    expect(createTailer()(link)).toEqual([]);
    expect(createTailer({ expectedUid: fs.statSync(real).uid + 1 })(real)).toEqual([]);
    expect(createTailer({ expectedUid: fs.statSync(real).uid })(real)).toEqual(['secret']);
  });

  it('claude source walks main + subagent transcripts', () => {
    const dir = tmp();
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(path.join(proj, 'sess', 'subagents'), { recursive: true });
    const line = (text) => `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`;
    fs.writeFileSync(path.join(proj, 'sess.jsonl'), line('main'));
    fs.writeFileSync(path.join(proj, 'sess', 'subagents', 'agent-1.jsonl'), line('sub') + 'not json\n');
    const source = createSource({ backend: 'claude', projectsDir: dir, env: {} });
    expect(source()).toEqual([
      { type: 'thinking', text: 'main' },
      { type: 'thinking', text: 'sub', source: 'subagent' },
    ]);
    expect(source()).toEqual([]);
  });

  it('codex source reads the events file', () => {
    const dir = tmp();
    const f = path.join(dir, 'codex-events.jsonl');
    fs.writeFileSync(f, `${JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'r' } })}\n`);
    expect(createSource({ backend: 'codex', codexEventsFile: f, env: {} })()).toEqual([{ type: 'thinking', text: 'r' }]);
  });
});

describe('queue and batching', () => {
  it('caps the queue (keeps newest, counts dropped) and batches', () => {
    const q = createQueue({ maxQueue: 5, maxBatch: 3, now: () => 0 });
    q.push(Array.from({ length: 8 }, (_, i) => ({ type: 'thinking', text: String(i) })));
    const b1 = q.take();
    expect(b1.dropped).toBe(3);
    expect(b1.events.map(e => e.text)).toEqual(['3', '4', '5']);
    expect(b1.events[0].ts).toBe('1970-01-01T00:00:00.000Z');
    const b2 = q.take();
    expect(b2.dropped).toBe(0);
    expect(b2.events.map(e => e.text)).toEqual(['6', '7']);
  });

  it('keeps at most one request in flight', async () => {
    let release;
    const send = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { release = r; }))
      .mockResolvedValue(true);
    const m = createMonitor({ source: () => [{ type: 'thinking', text: 'x' }], sinks: [{ send, disabled: false }] });
    m.poll();
    const p = m.flush();
    m.poll();
    m.flush();
    expect(send).toHaveBeenCalledTimes(1);
    release(true);
    await p;
    await m.drain();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('file sink writes JSONL', async () => {
    const f = path.join(tmp(), 'out.jsonl');
    await createFileSink(f).send({ events: [{ type: 'status', status: 'started' }], dropped: 2 });
    expect(fs.readFileSync(f, 'utf8').trim().split('\n').map(JSON.parse))
      .toEqual([{ type: 'status', status: 'started' }, { type: 'dropped', count: 2 }]);
  });
});

function mockFetch(handlers) {
  const calls = [];
  const fn = vi.fn(async (url, opts = {}) => {
    calls.push({ url, opts });
    for (const [match, h] of handlers) if (url.includes(match)) return h(url, opts);
    throw new Error(`unexpected ${url}`);
  });
  fn.calls = calls;
  return fn;
}
const json = (status, body) => ({ ok: status < 300, status, json: async () => body });

describe('http sink auth flow', () => {
  const env = {
    ...ENV,
    DASHBOARD_INGEST_URL: 'https://dash.example/',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/token?x=1',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-token',
  };
  const batch = { events: [{ type: 'thinking', text: 'hi' }], dropped: 0 };

  it('exchanges OIDC for a run token once, then posts batches with it', async () => {
    const fetchImpl = mockFetch([
      ['oidc.example', () => json(200, { value: 'jwt' })],
      ['/ingest/auth', () => json(200, { token: 'run-token', expires_at: new Date(Date.now() + 600000).toISOString() })],
      ['/ingest/123', () => json(202, {})],
    ]);
    const sink = createHttpSink({ env, fetchImpl, log: () => {} });
    expect(await sink.send(batch)).toBe(true);
    expect(await sink.send(batch)).toBe(true);
    const urls = fetchImpl.calls.map(c => c.url);
    expect(urls.filter(u => u.includes('oidc.example'))).toHaveLength(1);
    expect(new URL(urls[0]).searchParams.get('audience')).toBe('https://dash.example');
    const authCall = fetchImpl.calls[1];
    expect(authCall.opts.headers.authorization).toBe('Bearer jwt');
    expect(JSON.parse(authCall.opts.body)).toEqual({ run_id: '123', run_attempt: '2' });
    const post = fetchImpl.calls[2];
    expect(post.url).toBe('https://dash.example/ingest/123');
    expect(post.opts.headers.authorization).toBe('Bearer run-token');
    expect(JSON.parse(post.opts.body)).toEqual({ run_id: '123', run_attempt: '2', repository: 'o/r', seq: 0, dropped: 0, events: batch.events });
    expect(JSON.parse(fetchImpl.calls[3].opts.body).seq).toBe(1);
  });

  it('uses DASHBOARD_OIDC_AUDIENCE when set', async () => {
    const fetchImpl = mockFetch([
      ['oidc.example', () => json(200, { value: 'jwt' })],
      ['/ingest/auth', () => json(200, { token: 't' })],
      ['/ingest/123', () => json(200, {})],
    ]);
    await createHttpSink({ env: { ...env, DASHBOARD_OIDC_AUDIENCE: 'aud-x' }, fetchImpl, log: () => {} }).send(batch);
    expect(new URL(fetchImpl.calls[0].url).searchParams.get('audience')).toBe('aud-x');
  });

  it('re-auths once on 401', async () => {
    let posts = 0;
    const fetchImpl = mockFetch([
      ['oidc.example', () => json(200, { value: 'jwt' })],
      ['/ingest/auth', () => json(200, { token: 't' })],
      ['/ingest/123', () => json(++posts === 1 ? 401 : 200, {})],
    ]);
    expect(await createHttpSink({ env, fetchImpl, log: () => {} }).send(batch)).toBe(true);
    expect(fetchImpl.calls.filter(c => c.url.includes('/ingest/auth'))).toHaveLength(2);
  });

  it('auth failure disables the sink and warns once without leaking tokens', async () => {
    const log = vi.fn();
    const fetchImpl = mockFetch([
      ['oidc.example', () => json(200, { value: 'jwt' })],
      ['/ingest/auth', () => json(403, {})],
    ]);
    const sink = createHttpSink({ env, fetchImpl, log });
    expect(await sink.send(batch)).toBe(false);
    expect(await sink.send(batch)).toBe(false);
    expect(sink.disabled).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).not.toMatch(/jwt|req-token/);
  });

  it('missing OIDC env disables the sink (no-op)', async () => {
    const fetchImpl = vi.fn();
    const sink = createHttpSink({ env: { ...ENV, DASHBOARD_INGEST_URL: 'https://dash.example' }, fetchImpl, log: () => {} });
    expect(await sink.send(batch)).toBe(false);
    expect(sink.disabled).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('network errors never throw; repeated failures disable the sink', async () => {
    const fetchImpl = mockFetch([
      ['oidc.example', () => json(200, { value: 'jwt' })],
      ['/ingest/auth', () => json(200, { token: 't' })],
      ['/ingest/123', () => { throw new Error('ECONNREFUSED'); }],
    ]);
    const log = vi.fn();
    const sink = createHttpSink({ env, fetchImpl, log });
    for (let i = 0; i < 5; i++) expect(await sink.send(batch)).toBe(false);
    expect(sink.disabled).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe('no-op path', () => {
  it('main returns null and builds no sinks without DASHBOARD_INGEST_URL', async () => {
    const log = vi.fn();
    const fetchImpl = vi.fn();
    expect(await main({ env: { ...ENV }, fetchImpl, log })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(buildSinks(resolveConfig({ DASHBOARD_INGEST_URL: '  ' }))).toEqual([]);
  });

  it('an invalid URL is logged, not thrown', () => {
    const log = vi.fn();
    expect(buildSinks(resolveConfig({ DASHBOARD_INGEST_URL: 'not a url' }), { env: {}, log })).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('LIVE_MONITOR_LOCAL=1 builds only the file sink', () => {
    const cfg = resolveConfig({ LIVE_MONITOR_LOCAL: '1', LIVE_MONITOR_LOCAL_FILE: '/tmp/x.jsonl' });
    expect(cfg.localFile).toBe('/tmp/x.jsonl');
    expect(buildSinks(cfg)).toHaveLength(1);
  });
});

describe('review hardening', () => {
  it('masks short unquoted secrets and short Authorization credentials', () => {
    expect(redact('password=admin', {})).toBe('password=***');
    expect(redact('Authorization: Basic dXNlcjpwYXNz', {})).toBe('Authorization: Basic ***');
    expect(redact('Authorization: Bearer abc', {})).toBe('Authorization: Bearer ***');
    expect(redact('Basic usage notes', {})).toBe('Basic usage notes');
  });

  it('keeps a UTF-8 character split across reads, and resets on truncation', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lm-utf8-')), 't.jsonl');
    const bytes = Buffer.from('café\n');
    const read = createTailer();
    fs.writeFileSync(file, bytes.subarray(0, 4));
    expect(read(file)).toEqual([]);
    fs.appendFileSync(file, bytes.subarray(4));
    expect(read(file)).toEqual(['café']);
    fs.appendFileSync(file, bytes.subarray(0, 4));
    expect(read(file)).toEqual([]);
    fs.writeFileSync(file, 'ok\n');
    expect(read(file)).toEqual(['ok']);
  });

  it('rejects a non-https ingest URL before any request', () => {
    const fetchImpl = vi.fn();
    const env = { DASHBOARD_INGEST_URL: 'http://dash.example' };
    expect(() => createHttpSink({ env, fetchImpl })).toThrow('https');
    expect(buildSinks(resolveConfig(env), { env, fetchImpl, log: () => {} })).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
