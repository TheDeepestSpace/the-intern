import { describe, it, expect } from 'vitest';
import { rewriteGhArgs } from '../lib/gh-header.js';
import { buildHeader } from '../lib/comment-header.js';
import { sweep } from '../sweep-comment-headers.js';

const meta = { backend: 'claude', model: 'm1' };
const H = buildHeader(meta);
const files = { '/tmp/b.md': 'from file', '-': 'from stdin', '/tmp/t.md': '@dependabot rebase', '/tmp/in.json': JSON.stringify({ body: 'json body', event: 'COMMENT' }) };
const written = [];
const io = { readFile: (p) => files[p], writeTemp: (t) => { written.push(t); return `/tmp/w${written.length}`; } };
const rw = (...a) => rewriteGhArgs(a, meta, io);

describe('gh wrapper arg rewriting', () => {
  it('--body / -b / --body=', () => {
    expect(rw('issue', 'comment', '1', '--body', 'hi')).toEqual(['issue', 'comment', '1', '--body', H + 'hi']);
    expect(rw('pr', 'comment', '1', '-b', 'hi')).toEqual(['pr', 'comment', '1', '--body', H + 'hi']);
    expect(rw('pr', 'review', '1', '--approve', '--body=hi')).toEqual(['pr', 'review', '1', '--approve', '--body', H + 'hi']);
  });
  it('--body-file and stdin become an inline body', () => {
    expect(rw('pr', 'comment', '1', '--body-file', '/tmp/b.md')).toEqual(['pr', 'comment', '1', '--body', H + 'from file']);
    expect(rw('issue', 'comment', '1', '-F', '-')).toEqual(['issue', 'comment', '1', '--body', H + 'from stdin']);
  });
  it('gh api -f/-F body= on comment endpoints', () => {
    expect(rw('api', '-X', 'POST', 'repos/o/r/issues/1/comments', '-f', 'body=hi'))
      .toEqual(['api', '-X', 'POST', 'repos/o/r/issues/1/comments', '-f', `body=${H}hi`]);
    expect(rw('api', 'repos/o/r/pulls/1/comments/5/replies', '-F', 'body=@/tmp/b.md'))
      .toEqual(['api', 'repos/o/r/pulls/1/comments/5/replies', '-f', `body=${H}from file`]);
    expect(rw('api', '--method', 'PATCH', 'repos/o/r/issues/comments/9', '--raw-field=body=x'))
      .toEqual(['api', '--method', 'PATCH', 'repos/o/r/issues/comments/9', '-f', `body=${H}x`]);
    expect(rw('api', 'repos/o/r/pulls/1/reviews', '-f', 'event=COMMENT', '-f', 'body=r'))
      .toEqual(['api', 'repos/o/r/pulls/1/reviews', '-f', 'event=COMMENT', '-f', `body=${H}r`]);
  });
  it('gh api --input JSON', () => {
    const out = rw('api', 'repos/o/r/pulls/1/reviews', '--input', '/tmp/in.json');
    expect(out).toEqual(['api', 'repos/o/r/pulls/1/reviews', '--input', '/tmp/w1']);
    expect(JSON.parse(written[0])).toEqual({ body: H + 'json body', event: 'COMMENT' });
  });
  it('passes everything else through', () => {
    for (const a of [
      ['issue', 'view', '1'], ['pr', 'create', '--body', 'x'], ['api', 'repos/o/r/issues/1/comments'],
      ['api', '-X', 'GET', 'repos/o/r/issues/1/comments'], ['api', '-X', 'POST', 'repos/o/r/issues/1/labels', '-f', 'body=x'],
      ['api', 'repos/o/r/issues/1', '-X', 'PATCH', '-f', 'body=x'],
    ]) expect(rw(...a)).toEqual(a);
  });
  it('is idempotent', () => {
    const once = rw('issue', 'comment', '1', '--body', 'hi');
    expect(rw(...once)).toEqual(once);
  });
  it('leaves trigger comments raw', () => {
    expect(rw('pr', 'comment', '1', '--body', '@dependabot rebase')).toEqual(['pr', 'comment', '1', '--body', '@dependabot rebase']);
    expect(rw('issue', 'comment', '1', '--body-file', '/tmp/t.md')).toEqual(['issue', 'comment', '1', '--body', '@dependabot rebase']);
    expect(rw('api', 'repos/o/r/issues/1/comments', '-f', 'body=@the-intern-bot do x')).toEqual(['api', 'repos/o/r/issues/1/comments', '-f', 'body=@the-intern-bot do x']);
  });
});

describe('header sweep', () => {
  const bot = 'the-intern-bot[bot]';
  const since = '2026-01-01T10:00:00Z';
  const mk = (id, over = {}) => ({ id, user: { login: bot }, created_at: '2026-01-01T11:00:00Z', body: 'plain', ...over });
  async function run(issue, review = [], prs = [], reviews = []) {
    const calls = [];
    const api = async (method, path, body) => {
      calls.push([method, path, body]);
      if (path.includes('/issues/comments?')) return issue;
      if (path.includes('/pulls/comments?')) return review;
      if (path.includes('/pulls?')) return prs;
      if (path.includes('/reviews')) return reviews;
      return {};
    };
    const out = await sweep({ api, repo: 'o/r', since, bot, meta, log: () => {} });
    return { out, patches: calls.filter((c) => c[0] === 'PATCH') };
  }
  it('patches headerless bot comments (issue + review comments)', async () => {
    const { out, patches } = await run([mk(1)], [mk(2)]);
    expect(out.patched).toBe(2);
    expect(patches).toEqual([
      ['PATCH', '/repos/o/r/issues/comments/1', { body: H + 'plain' }],
      ['PATCH', '/repos/o/r/pulls/comments/2', { body: H + 'plain' }],
    ]);
  });
  it('skips marked, old, non-App and trigger comments', async () => {
    const { patches } = await run([
      mk(1, { body: H + 'x' }), mk(2, { created_at: '2025-12-31T00:00:00Z' }),
      mk(3, { user: { login: 'human' } }), mk(4, { body: '@dependabot rebase' }),
    ]);
    expect(patches).toEqual([]);
  });
  it('only reports unpatchable headerless reviews', async () => {
    const { out, patches } = await run([], [], [{ number: 7, updated_at: '2026-01-01T12:00:00Z' }],
      [{ id: 9, body: 'r', user: { login: bot }, submitted_at: '2026-01-01T11:30:00Z' }]);
    expect(out.skippedReviews).toBe(1);
    expect(patches).toEqual([]);
  });
});
