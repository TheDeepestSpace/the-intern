import { describe, it, expect, vi } from 'vitest';
import { isEmptyRepo, findEmptyRepos } from '../find-empty-repos.js';

const res = (status, body = []) => ({ status, ok: status < 400, json: async () => body });

describe('find-empty-repos', () => {
  it('treats 409 and an empty commit list as empty, anything else as non-empty', async () => {
    expect(await isEmptyRepo('o/a', 't', async () => res(409))).toBe(true);
    expect(await isEmptyRepo('o/a', 't', async () => res(200, []))).toBe(true);
    expect(await isEmptyRepo('o/a', 't', async () => res(200, [{ sha: 'x' }]))).toBe(false);
    expect(await isEmptyRepo('o/a', 't', async () => res(500))).toBe(false);
  });

  it('fails open when a check throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = async (url) => { if (url.includes('/o/b/')) throw new Error('boom'); return res(409); };
    expect(await findEmptyRepos(['o/a', 'o/b'], 't', f)).toEqual(['o/a']);
    spy.mockRestore();
  });
});
