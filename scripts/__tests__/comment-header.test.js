import { describe, it, expect } from 'vitest';
import { buildHeader, withHeader, stripHeader } from '../lib/comment-header.js';

describe('comment header', () => {
  it('shows backend then model with a hidden marker', () => {
    expect(buildHeader({ backend: 'claude', model: 'claude-sonnet-5-5' })).toBe(
      '<sub>claude · claude-sonnet-5-5</sub>\n<!-- the-intern: backend=claude model=claude-sonnet-5-5 -->\n\n');
  });
  it('falls back to the-intern when unknown', () => {
    expect(buildHeader()).toContain('<sub>the-intern</sub>');
    expect(buildHeader({ backend: 'codex' })).toContain('<sub>codex</sub>');
  });
  it('rejects unsafe values', () => {
    expect(buildHeader({ backend: 'x', model: '--> <script>' })).not.toContain('script');
  });
  it('strips agent-written duplicates and is idempotent', () => {
    const meta = { backend: 'claude', model: 'm1' };
    const once = withHeader('<sub>claude · m1</sub>\n<!-- the-intern: backend=claude model=m1 -->\n\nhello', meta);
    expect(once).toBe(buildHeader(meta) + 'hello');
    expect(withHeader(once, meta)).toBe(once);
    expect(stripHeader('hi')).toBe('hi');
  });
});
