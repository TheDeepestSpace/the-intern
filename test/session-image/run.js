#!/usr/bin/env node
// Integration tests for the published the-intern session image
// (ghcr.io/…-session): GitHub App auth with a privileged supervisor and a
// genuinely unprivileged worker, fail-closed token renewal, and the
// initialize-time validation that gates the `ready` event.
//
// Image mode (CI, .github/workflows/docker-build.yml):
//   node test/session-image/run.js --image ghcr.io/…-session:sha-…
//
// Local mode (no docker; must run as root so the supervisor can switch uid,
// and the worker user must exist and be sudo-less):
//   sudo node test/session-image/run.js --binary ./the-intern/the-intern \
//        --worker internworker [--sudo-user dev]
//
// Both modes exercise the same protocol scenarios; image mode additionally
// covers the baked config, the entrypoint's env-driven GitHub overlay and the
// image's `intern` worker user. The backend is replaced by
// test/session-image/stub/claude (see its header), which reports the worker's
// real uid/groups/sudo/tokens/write-access back through the answer event.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn, execFileSync } = require('child_process');

// ---------- arguments ----------
const args = process.argv.slice(2);
const opt = (name, fallback = undefined) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const IMAGE = opt('image');
const BINARY = opt('binary');
const WORKER_USER = opt('worker', 'intern'); // image worker is `intern`
const SUDO_USER = opt('sudo-user', 'dev'); // a user that IS in the sudo group
if (!IMAGE && !BINARY) {
  console.error('usage: run.js --image <tag> | --binary <path> [--worker <user>] [--sudo-user <user>]');
  process.exit(2);
}
if (BINARY && process.getuid() !== 0) {
  console.error('local mode must run as root (the supervisor switches uid to the worker)');
  process.exit(2);
}

// The stub must be readable+executable by the unprivileged worker, and the
// repo checkout may not be world-traversable — stage it under /tmp.
const STUB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'intern-stub-'));
fs.chmodSync(STUB_DIR, 0o755);
fs.copyFileSync(path.join(__dirname, 'stub', 'claude'), path.join(STUB_DIR, 'claude'));
fs.chmodSync(path.join(STUB_DIR, 'claude'), 0o755);
const STUB_PATH_IMAGE = '/stub:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

// ---------- GitHub App credentials + mock API ----------
const APP_KEY_PEM = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

function startMock() {
  const state = { mints: 0, fail: false, expiryMs: 60 * 60 * 1000, sawAuthHeader: false, badRequests: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const auth = req.headers.authorization || '';
      if (/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(auth)) state.sawAuthHeader = true;
      else state.badRequests.push(`bad auth header: ${auth.slice(0, 20)}`);
      if (req.method === 'GET' && /^\/repos\/[^/]+\/[^/]+\/installation$/.test(req.url)) {
        res.end(JSON.stringify({ id: 42 }));
        return;
      }
      if (req.method === 'POST' && req.url === '/app/installations/42/access_tokens') {
        if (state.fail) {
          res.statusCode = 500;
          res.end(JSON.stringify({ message: 'mock mint failure' }));
          return;
        }
        state.mints += 1;
        res.statusCode = 201;
        res.end(JSON.stringify({
          token: `tok-${state.mints}`,
          expires_at: new Date(Date.now() + state.expiryMs).toISOString(),
        }));
        return;
      }
      state.badRequests.push(`unexpected ${req.method} ${req.url}`);
      res.statusCode = 404;
      res.end('{}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ state, server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

// ---------- session process (docker or local) ----------
class SessionProc {
  // opts: {env, entrypointArgs (image: override entrypoint w/ these binary args),
  //        restrictedPath (image: PATH without /usr/local/bin)}
  constructor(opts = {}) {
    this.events = [];
    this.waiters = [];
    this.exited = null;
    const env = opts.env || {};
    if (IMAGE) {
      const dockerArgs = ['run', '-i', '--rm', '--network', 'host',
        '-v', `${STUB_DIR}:/stub:ro`,
        '-e', `PATH=${opts.restrictedPath || STUB_PATH_IMAGE}`];
      for (const [k, v] of Object.entries(env)) dockerArgs.push('-e', `${k}=${v}`);
      if (opts.entrypointArgs) dockerArgs.push('--entrypoint', '/usr/local/bin/the-intern');
      dockerArgs.push(IMAGE);
      if (opts.entrypointArgs) dockerArgs.push(...opts.entrypointArgs);
      this.proc = spawn('docker', dockerArgs, { stdio: ['pipe', 'pipe', 'inherit'] });
    } else {
      const base = {
        PATH: opts.restrictedPath || `${STUB_DIR}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
        HOME: process.env.HOME || '/root',
      };
      this.proc = spawn(BINARY, ['session', '--stdio'], {
        env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'inherit'],
      });
    }
    this.proc.on('exit', (code, signal) => {
      this.exited = { code, signal };
      this.#wake();
    });
    readline.createInterface({ input: this.proc.stdout }).on('line', (line) => {
      try {
        this.events.push(JSON.parse(line));
      } catch {
        this.events.push({ event: '__unparseable__', line });
      }
      this.#wake();
    });
  }

  #wake() { for (const w of this.waiters.splice(0)) w(); }

  send(obj) { this.proc.stdin.write(`${JSON.stringify(obj)}\n`); }

  async waitEvent(pred, what, timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    let cursor = 0;
    for (;;) {
      for (; cursor < this.events.length; cursor++) {
        if (pred(this.events[cursor])) return this.events[cursor];
      }
      if (this.exited) throw new Error(`process exited (${JSON.stringify(this.exited)}) while waiting for ${what}; events: ${JSON.stringify(this.events)}`);
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; events: ${JSON.stringify(this.events)}`);
      await new Promise((r) => { this.waiters.push(r); setTimeout(r, 500); });
    }
  }

  async waitExit(timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs;
    while (!this.exited) {
      if (Date.now() > deadline) throw new Error('timed out waiting for exit');
      await new Promise((r) => { this.waiters.push(r); setTimeout(r, 500); });
    }
    return this.exited;
  }

  kill() { try { this.proc.kill('SIGKILL'); } catch { /* already gone */ } }
}

// ---------- assertions ----------
let failures = 0;
function check(cond, msg, extra) {
  if (cond) {
    console.log(`    ok: ${msg}`);
  } else {
    failures += 1;
    console.error(`    FAIL: ${msg}${extra === undefined ? '' : ` — ${JSON.stringify(extra)}`}`);
  }
}

// ---------- config plumbing ----------
// Local mode has no entrypoint: recreate its state layout and pass the
// equivalent config on initialize. Image mode scenario 1/2 use the baked
// config + env overlay instead, so the entrypoint itself is under test.
function localStateDir() {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'intern-state-'));
  fs.chmodSync(state, 0o755); // the worker must be able to traverse into memory/
  const mem = path.join(state, 'memory');
  fs.mkdirSync(mem);
  execFileSync('git', ['-C', mem, 'init', '-q']);
  execFileSync('git', ['-C', mem, 'config', 'user.name', 't']);
  execFileSync('git', ['-C', mem, 'config', 'user.email', 't@t']);
  fs.writeFileSync(path.join(mem, 'convo.md'), 'prior context\n');
  execFileSync('git', ['-C', mem, 'add', 'convo.md']);
  execFileSync('git', ['-C', mem, 'commit', '-q', '-m', 'init']);
  return state;
}

function managedConfig(stateDir, apiBase) {
  return {
    name: 'integration',
    backend: 'claude',
    turn_timeout_seconds: 120,
    memory: { kind: 'chat', key: 'session:it', dir: `${stateDir}/memory`, file: 'convo.md', adopt: true },
    checkpoint: 'turn',
    state_dir: stateDir,
    workdir: `${stateDir}/memory`,
    worker: { user: WORKER_USER },
    github: { access: [{ repo: 'octo/repo', scope: 'read/write' }], api_base: apiBase },
  };
}

function startManagedSession(mock, extraEnv = {}) {
  const env = {
    APP_ID: '1234',
    APP_PRIVATE_KEY: Buffer.from(APP_KEY_PEM).toString('base64'),
    APP_INSTALLATION_ID: '42',
    GH_TOKEN: 'ambient-host-token',
    GITHUB_TOKEN: 'ambient-host-token',
    ...extraEnv,
  };
  if (IMAGE) {
    // Baked config + entrypoint overlay: enable GitHub auth purely via env.
    env.THE_INTERN_GITHUB_ACCESS = JSON.stringify([{ repo: 'octo/repo', scope: 'read/write' }]);
    env.THE_INTERN_GITHUB_API_BASE = mock.url;
    const proc = new SessionProc({ env });
    proc.send({ type: 'initialize', id: 'init' });
    return { proc, stateDir: null };
  }
  const stateDir = localStateDir();
  const proc = new SessionProc({ env });
  proc.send({ type: 'initialize', id: 'init', config: managedConfig(stateDir, mock.url) });
  return { proc, stateDir };
}

async function runTurn(proc, id, message) {
  proc.send({ type: 'turn', id, message });
  return proc.waitEvent(
    (e) => ['answer', 'interrupted', 'error'].includes(e.event) && e.id === id,
    `terminal event of ${id}`,
  );
}

const parseReport = (answer) => JSON.parse(answer.result);

// ---------- scenarios ----------
async function scenarioHappyPath() {
  const mock = await startMock();
  const { proc } = startManagedSession(mock);
  try {
    const ready = await proc.waitEvent((e) => ['ready', 'error'].includes(e.event), 'ready');
    check(ready.event === 'ready', 'initialize produces ready', ready);
    check(mock.state.mints >= 1, 'a token was minted before ready', mock.state);
    check(mock.state.sawAuthHeader, 'mint request carried an app JWT', mock.state.badRequests);

    const answer = await runTurn(proc, 't-1', 'report');
    check(answer.event === 'answer' && answer.is_error === false, 'turn 1 succeeds', answer);
    const report = parseReport(answer);
    check(report.uid !== 0, 'backend does not run as root', report.uid);
    check(!report.groups.some((g) => ['sudo', 'wheel', 'admin', 'root'].includes(g)),
      'worker is in no sudo-capable group', report.groups);
    check(report.sudo === 'blocked', 'worker cannot sudo', report.sudo);
    check(report.env.GH_TOKEN === 'tok-1' && report.env.GITHUB_TOKEN === 'tok-1',
      'backend sees the minted scoped token', report.env);
    check(report.privilegedEnvVisible.length === 0,
      'APP_PRIVATE_KEY and friends never reach the backend', report.privilegedEnvVisible);
    for (const label of ['workdir', 'convo.md', 'claude_config_dir', 'codex_home']) {
      check(report.writes[label] === 'ok', `worker can write ${label}`, report.writes);
    }
    const checkpoint = proc.events.find((e) => e.event === 'checkpoint');
    check(checkpoint && checkpoint.ok === true, 'memory checkpoint committed', checkpoint);

    proc.send({ type: 'shutdown', id: 's' });
    const sd = await proc.waitEvent((e) => e.event === 'shutdown', 'shutdown');
    check(sd.ok === true, 'graceful shutdown checkpoints memory', sd);
    const exit = await proc.waitExit();
    check(exit.code === 0, 'exit code 0', exit);
  } finally {
    proc.kill();
    mock.server.close();
  }
}

async function scenarioFailClosedRenewal() {
  const mock = await startMock();
  mock.state.expiryMs = 1000; // every Token() call re-mints
  const { proc } = startManagedSession(mock);
  try {
    const ready = await proc.waitEvent((e) => ['ready', 'error'].includes(e.event), 'ready');
    check(ready.event === 'ready', 'initialize produces ready', ready);

    const a1 = await runTurn(proc, 't-1', 'first');
    check(a1.event === 'answer' && a1.is_error === false, 'turn 1 succeeds', a1);
    const r1 = parseReport(a1);
    check(r1.env.GH_TOKEN === 'tok-2', 'turn 1 ran on a freshly renewed token', r1.env);
    check(r1.calls === 1, 'one backend call so far', r1.calls);

    mock.state.fail = true;
    const a2 = await runTurn(proc, 't-2', 'second');
    check(a2.event === 'answer' && a2.is_error === true, 'renewal failure fails the turn', a2);
    check((a2.failure || '').includes('failing closed'), 'failure is explicit about failing closed', a2.failure);

    mock.state.fail = false;
    const a3 = await runTurn(proc, 't-3', 'third');
    check(a3.event === 'answer' && a3.is_error === false, 'renewal recovery works', a3);
    const r3 = parseReport(a3);
    check(r3.calls === 2, 'the failed-closed turn never spawned a backend', r3.calls);
    check(r3.env.GH_TOKEN === 'tok-3', 'recovered turn runs on a fresh token (never the ambient one)', r3.env);

    proc.send({ type: 'shutdown', id: 's' });
    await proc.waitExit();
  } finally {
    proc.kill();
    mock.server.close();
  }
}

// Initialize-time validation: each case must produce `error` (or `ready` for
// the positive control) — never a turn-time surprise.
async function scenarioInitializeValidation() {
  const baseCfg = { backend: 'claude', turn_timeout_seconds: 60, memory: { kind: 'none' }, workdir: '/tmp' };
  const cases = [
    {
      name: 'github configured but APP_ID/APP_PRIVATE_KEY missing',
      env: {},
      config: { ...baseCfg, github: { access: [{ repo: 'octo/repo', scope: 'read' }] } },
      expectError: /APP_ID|APP_PRIVATE_KEY/,
    },
    {
      name: 'worker user does not exist',
      env: {},
      config: { ...baseCfg, worker: { user: 'no-such-user-xyz' } },
      expectError: /worker user/,
    },
    {
      name: 'sudo-capable worker user is refused',
      env: {},
      config: { ...baseCfg, worker: { user: SUDO_USER } },
      expectError: /privileged group/,
    },
    {
      name: 'missing backend executable is refused',
      env: {},
      config: { ...baseCfg, backend: 'codex' },
      restrictedPath: '/usr/bin:/bin', // no codex (and no stub) on PATH
      expectError: /codex/,
    },
    {
      name: 'workspace the worker cannot write is refused',
      env: {},
      config: { ...baseCfg, worker: { user: WORKER_USER }, workdir: '/etc' },
      expectError: /not writable/,
    },
    {
      name: 'positive control: valid config reaches ready',
      env: {},
      config: { ...baseCfg, worker: { user: WORKER_USER } },
      expectError: null,
    },
  ];

  for (const c of cases) {
    console.log(`  case: ${c.name}`);
    const proc = new SessionProc({
      env: c.env,
      restrictedPath: c.restrictedPath,
      entrypointArgs: IMAGE ? ['session', '--stdio'] : undefined,
    });
    try {
      proc.send({ type: 'initialize', id: 'i', config: c.config });
      const ev = await proc.waitEvent((e) => ['ready', 'error'].includes(e.event), 'ready/error');
      if (c.expectError) {
        check(ev.event === 'error', 'initialize is rejected', ev);
        check(c.expectError.test(ev.message || ''), `error mentions ${c.expectError}`, ev.message);
        check(!proc.events.some((e) => e.event === 'ready'), 'ready was never emitted', proc.events);
      } else {
        check(ev.event === 'ready', 'initialize succeeds', ev);
      }
      proc.proc.stdin.end();
      await proc.waitExit();
    } finally {
      proc.kill();
    }
  }
}

// ---------- main ----------
(async () => {
  if (IMAGE) {
    console.log(`pulling ${IMAGE}…`);
    execFileSync('docker', ['pull', IMAGE], { stdio: 'inherit' });
  }
  const scenarios = [
    ['managed GitHub auth + unprivileged worker (happy path)', scenarioHappyPath],
    ['fail closed on installation-token renewal failure', scenarioFailClosedRenewal],
    ['initialize-time validation gates ready', scenarioInitializeValidation],
  ];
  for (const [name, fn] of scenarios) {
    console.log(`\nscenario: ${name}`);
    try {
      await fn();
    } catch (e) {
      failures += 1;
      console.error(`    FAIL (scenario aborted): ${e.message}`);
    }
  }
  console.log(failures === 0 ? '\nall session-image integration tests passed' : `\n${failures} failure(s)`);
  process.exit(failures === 0 ? 0 : 1);
})();
