#!/usr/bin/env node
// `gh` shim for agent sessions: stamps the backend/model header onto every
// comment/review body the agent posts, then execs the real gh. Installed by
// install-gh-wrapper.js ahead of the real gh on the agent's PATH. Env:
//   THE_INTERN_BACKEND / THE_INTERN_MODEL  header metadata
//   THE_INTERN_REAL_GH                     absolute path of the real gh
// Fails open: any rewrite error runs the original command unchanged.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { rewriteGhArgs } = require('./lib/gh-header.js');

function metaFromEnv(env) {
  const model = String(env.THE_INTERN_MODEL || '').trim();
  return { backend: env.THE_INTERN_BACKEND, model: model === 'default' ? '' : model };
}

function main() {
  const real = process.env.THE_INTERN_REAL_GH || 'gh';
  const argv = process.argv.slice(2);
  const temps = [];
  const io = {
    readFile: (p) => fs.readFileSync(p === '-' ? 0 : p, 'utf8'),
    writeTemp: (text) => {
      const f = path.join(os.tmpdir(), `the-intern-gh-${process.pid}-${temps.length}.json`);
      fs.writeFileSync(f, text, { mode: 0o600 });
      temps.push(f);
      return f;
    },
  };
  let args = argv;
  let consumedStdin = false;
  const origRead = io.readFile;
  io.readFile = (p) => { if (p === '-') consumedStdin = true; return origRead(p); };
  try { args = rewriteGhArgs(argv, metaFromEnv(process.env), io); } catch { args = argv; }
  const r = spawnSync(real, args, { stdio: consumedStdin ? ['ignore', 'inherit', 'inherit'] : 'inherit' });
  for (const f of temps) { try { fs.unlinkSync(f); } catch { /* best effort */ } }
  process.exit(r.status ?? 1);
}

if (require.main === module) main();
module.exports = { metaFromEnv };
