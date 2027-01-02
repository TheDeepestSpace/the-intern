#!/usr/bin/env node
// `intern-fly`: the dispatched agent's Fly.io helper (the-intern/docs/fly-broker.md).
// A thin client for the worker's Fly broker: it holds no Fly token, only this
// run's short-lived GitHub OIDC token (refreshed by scripts/fly-broker.js),
// and can only ask for the fixed ops the broker implements. Installed by
// dispatcher.yml as $RUN_DIR/fly/bin/intern-fly (see installWrapper).
'use strict';
const fs = require('fs');
const path = require('path');

const USAGE = `usage: intern-fly <op> [args]

read (always, for apps in this repo's Fly org):
  info                                  your access level, org, PR prefix and limits
  apps                                  apps in the org
  status   <app>                        app + machine states
  machines <app>                        machine list
  machine  <app> <machine-id>           one machine (config redacted)
  crash    <app>                        stopped/failed machines and their exit events
  logs     <app> [--machine ID] [--region R] [--limit N]   recent logs (default 200 lines)
  releases <app>                        recent releases

write (only with an owner grant, only apps named <prefix>-pr-<N>[-suffix]):
  app-create      <app>
  app-destroy     <app>
  machine-create  <app> --config '<json>'|@file.json [--region R] [--name N]
  machine-start|machine-stop|machine-restart|machine-destroy <app> <machine-id>
  machine-scale   <app> <machine-id> [--cpus N] [--memory MB]

No write access? Don't work around it: comment on your issue/PR saying which
app, which op and why, and stop. The owner re-dispatches with fly=write.`;

// argv -> { op, args } for the broker. Throws on bad usage.
function parseArgs(argv, readFile = (f) => fs.readFileSync(f, 'utf8')) {
  const [op, ...rest] = argv;
  if (!op || op === '-h' || op === '--help' || op === 'help') return null;
  const pos = [];
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = rest[i + 1];
      if (v === undefined) throw new Error(`--${k} needs a value`);
      flags[k] = v;
      i++;
    } else pos.push(a);
  }
  const args = {};
  const needPos = (n, names) => {
    if (pos.length !== n) throw new Error(`${op}: expected ${names}`);
    names.split(' ').forEach((name, i) => { args[name.replace(/[<>]/g, '')] = pos[i]; });
  };
  const noFlags = () => { if (Object.keys(flags).length) throw new Error(`${op}: takes no flags`); };
  switch (op) {
    case 'info': case 'apps':
      needPos(0, ''); noFlags(); break;
    case 'status': case 'machines': case 'crash': case 'releases': case 'app-create': case 'app-destroy':
      needPos(1, '<app>'); noFlags(); break;
    case 'machine': case 'machine-start': case 'machine-stop': case 'machine-restart': case 'machine-destroy':
      needPos(2, '<app> <machine>'); noFlags(); break;
    case 'logs':
      needPos(1, '<app>');
      for (const k of Object.keys(flags)) if (!['machine', 'region', 'limit'].includes(k)) throw new Error(`logs: unknown flag --${k}`);
      if (flags.machine) args.machine = flags.machine;
      if (flags.region) args.region = flags.region;
      if (flags.limit) args.limit = Number(flags.limit);
      break;
    case 'machine-create': {
      needPos(1, '<app>');
      for (const k of Object.keys(flags)) if (!['config', 'region', 'name'].includes(k)) throw new Error(`machine-create: unknown flag --${k}`);
      if (!flags.config) throw new Error('machine-create: --config is required');
      const text = flags.config.startsWith('@') ? readFile(flags.config.slice(1)) : flags.config;
      try { args.config = JSON.parse(text); } catch { throw new Error('machine-create: --config is not valid JSON'); }
      if (flags.region) args.region = flags.region;
      if (flags.name) args.name = flags.name;
      break;
    }
    case 'machine-scale':
      needPos(2, '<app> <machine>');
      for (const k of Object.keys(flags)) if (!['cpus', 'memory'].includes(k)) throw new Error(`machine-scale: unknown flag --${k}`);
      if (flags.cpus) args.cpus = Number(flags.cpus);
      if (flags.memory) args.memory_mb = Number(flags.memory);
      break;
    default:
      throw new Error(`unknown op '${op}'`);
  }
  return { op, args };
}

function format(op, data) {
  if (op === 'logs' && Array.isArray(data?.result)) return data.result.join('\n');
  return JSON.stringify(data?.result ?? data, null, 2);
}

async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const out = deps.out || ((s) => process.stdout.write(`${s}\n`));
  const err = deps.err || ((s) => process.stderr.write(`${s}\n`));
  let req;
  try {
    req = parseArgs(argv, deps.readFile);
  } catch (e) {
    err(`intern-fly: ${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (!req) { out(USAGE); return 0; }
  const statusFile = env.INTERN_FLY_STATUS_FILE;
  let status = null;
  try { status = JSON.parse(fs.readFileSync(statusFile, 'utf8')); } catch { /* none */ }
  if (status && !status.enabled) {
    err(`intern-fly: no Fly access for this run: ${status.reason || 'not enabled'}`);
    return 3;
  }
  let token = '';
  try { token = fs.readFileSync(env.INTERN_FLY_TOKEN_FILE, 'utf8').trim(); } catch { /* none */ }
  if (!token || !env.INTERN_FLY_URL) {
    err('intern-fly: the Fly broker is not available in this run');
    return 3;
  }
  const f = deps.fetchImpl || fetch;
  let res;
  try {
    res = await f(`${env.INTERN_FLY_URL.replace(/\/+$/, '')}/fly`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    err(`intern-fly: broker unreachable: ${e.message}`);
    return 1;
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* text */ }
  if (!res.ok || !data || data.ok === false) {
    err(`intern-fly: ${req.op} failed (${res.status}): ${data?.error || text.slice(0, 500)}`);
    return res.status === 403 ? 4 : 1;
  }
  out(format(req.op, data));
  return 0;
}

// Writes DIR/bin/intern-fly (root-owned, 0755) with the broker URL and the
// token/status file paths baked in, so the agent's environment needs nothing.
function installWrapper(dir, { url, tokenFile, statusFile, script = __filename }) {
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const shim = [
    '#!/bin/sh',
    `INTERN_FLY_URL=${q(url)} INTERN_FLY_TOKEN_FILE=${q(tokenFile)} INTERN_FLY_STATUS_FILE=${q(statusFile)} \\`,
    `  exec node ${q(script)} "$@"`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'bin', 'intern-fly'), shim, { mode: 0o755 });
  for (const d of [dir, path.join(dir, 'bin')]) fs.chmodSync(d, 0o755);
  return path.join(dir, 'bin');
}

if (require.main === module) {
  if (process.argv[2] === '--install') {
    const [, , , dir, url, tokenFile, statusFile] = process.argv;
    console.log(installWrapper(dir, { url, tokenFile, statusFile }));
  } else {
    main().then((code) => { process.exitCode = code; });
  }
}

module.exports = { parseArgs, main, installWrapper, USAGE };
