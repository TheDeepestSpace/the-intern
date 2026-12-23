#!/usr/bin/env node
// Installs the gh header shim into DIR (default /tmp/the-intern-gh): copies the
// wrapper + libs and writes DIR/bin/gh. Prints the real gh path so the caller
// can export THE_INTERN_REAL_GH. Prepend DIR/bin to the agent's PATH.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

function findRealGh(pathVar, skipDir) {
  for (const d of String(pathVar || '').split(path.delimiter)) {
    if (!d || path.resolve(d) === path.resolve(skipDir)) continue;
    const f = path.join(d, 'gh');
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { /* next */ }
  }
  return '';
}

function install(dir, env = process.env) {
  const src = __dirname;
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(src, 'gh-wrapper.js'), path.join(dir, 'gh-wrapper.js'));
  for (const f of ['gh-header.js', 'comment-header.js']) fs.copyFileSync(path.join(src, 'lib', f), path.join(dir, 'lib', f));
  const real = findRealGh(env.PATH, path.join(dir, 'bin'));
  const shim = `#!/bin/sh\nexec node ${JSON.stringify(path.join(dir, 'gh-wrapper.js'))} "$@"\n`;
  fs.writeFileSync(path.join(dir, 'bin', 'gh'), shim, { mode: 0o755 });
  for (const d of [dir, path.join(dir, 'bin'), path.join(dir, 'lib')]) fs.chmodSync(d, 0o755);
  return { real, bin: path.join(dir, 'bin') };
}

if (require.main === module) {
  const { real, bin } = install(process.argv[2] || '/tmp/the-intern-gh');
  console.log(JSON.stringify({ real, bin }));
}
module.exports = { install, findRealGh };
