import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

describe('dev sudo revocation (issue #350)', () => {
  for (const wf of ['dispatcher', 'specage', 'telegram-session']) {
    const src = read(`.github/workflows/${wf}.yml`);
    it(`${wf}.yml revokes dev sudo and never re-grants it`, () => {
      expect(src).toContain('scripts/revoke-dev-sudo.sh');
      expect(src).not.toMatch(/NOPASSWD/);
    });
    it(`${wf}.yml revokes sudo before starting the token refresher`, () => {
      expect(src.indexOf('revoke-dev-sudo.sh')).toBeLessThan(src.indexOf('refresh-gh-token.js'));
    });
  }
  it('script fails closed if sudo still works', () => {
    const s = read('scripts/revoke-dev-sudo.sh');
    expect(s).toMatch(/sudo -n true/);
    expect(s).toMatch(/exit 1/);
  });
});
