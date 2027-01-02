import { describe, it, expect } from 'vitest';
import { buildHeader, withHeader, stripHeader } from '../lib/comment-header.js';

describe('comment header', () => {
  it('shows backend then model with a hidden marker', () => {
    expect(buildHeader({ backend: 'claude', model: 'claude-sonnet-5-5' })).toBe(
      '\n\n<sub>claude · claude-sonnet-5-5</sub>\n<!-- the-intern: backend=claude model=claude-sonnet-5-5 -->\n');
  });
  it('falls back to the-intern when unknown', () => {
    expect(buildHeader()).toContain('<sub>the-intern</sub>');
    expect(buildHeader({ backend: 'x' })).toContain('<sub>x</sub>');
  });
  it('resolves the backend default model when none given', () => {
    expect(buildHeader({ backend: 'codex', model: 'default' })).toContain('codex · gpt-6.3-astra');
    expect(buildHeader({ backend: 'claude' })).toMatch(/model=claude-/);
  });
  it('rejects unsafe values', () => {
    expect(buildHeader({ backend: 'x', model: '--> <script>' })).not.toContain('script');
  });
  it('strips agent-written duplicates and is idempotent', () => {
    const meta = { backend: 'claude', model: 'm1' };
    const once = withHeader('<sub>claude · m1</sub>\n<!-- the-intern: backend=claude model=m1 -->\n\nhello', meta);
    expect(once).toBe('hello' + buildHeader(meta));
    expect(withHeader('hello\n\n<sub>claude · m0</sub>\n<!-- the-intern: backend=claude model=m0 -->', meta)).toBe(once);
    expect(withHeader(once, meta)).toBe(once);
    expect(stripHeader('hi')).toBe('hi');
  });
});
