import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';

// send-telegram.js is replaced by a stub via a copied-script layout so the
// message text can be inspected without network access.
describe('notify-failure error tail', () => {
  it('appends the redacted tail of ERROR_LOG_FILE to the alert', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-failure-'));
    fs.copyFileSync(path.resolve(__dirname, '../notify-failure.js'), path.join(dir, 'notify-failure.js'));
    const out = path.join(dir, 'msg.txt');
    fs.writeFileSync(path.join(dir, 'send-telegram.js'), `require('fs').writeFileSync(${JSON.stringify(out)}, process.argv[2]);`);
    const log = path.join(dir, 'err.log');
    fs.writeFileSync(log, 'line1\n::error::push failed: https://x:ghs_secret123@github.com/a/b GH001 file too large\n');
    execFileSync(process.execPath, [path.join(dir, 'notify-failure.js')], {
      env: { ...process.env, RUN_URL: 'https://run', ERROR_LOG_FILE: log },
    });
    const msg = fs.readFileSync(out, 'utf8');
    expect(msg).toContain('Error (last lines):');
    expect(msg).toContain('GH001 file too large');
    expect(msg).not.toContain('ghs_secret123');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('ignores an ERROR_LOG_FILE that is a symlink', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-failure-'));
    fs.copyFileSync(path.resolve(__dirname, '../notify-failure.js'), path.join(dir, 'notify-failure.js'));
    const out = path.join(dir, 'msg.txt');
    fs.writeFileSync(path.join(dir, 'send-telegram.js'), `require('fs').writeFileSync(${JSON.stringify(out)}, process.argv[2]);`);
    const secret = path.join(dir, 'secret.txt');
    fs.writeFileSync(secret, 'TOP-SECRET-VALUE\n');
    const link = path.join(dir, 'err.log');
    fs.symlinkSync(secret, link);
    execFileSync(process.execPath, [path.join(dir, 'notify-failure.js')], {
      env: { ...process.env, RUN_URL: 'https://run', ERROR_LOG_FILE: link },
    });
    expect(fs.readFileSync(out, 'utf8')).not.toContain('TOP-SECRET-VALUE');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
