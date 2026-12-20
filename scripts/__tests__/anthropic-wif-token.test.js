import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
const { exchangeToken, fetchOidcToken, main } = require('../anthropic-wif-token.js');

const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body });

describe('anthropic WIF', () => {
  it('exchanges a jwt for an access token with the federation ids', async () => {
    const f = vi.fn(async () => ok({ access_token: 'at' }));
    expect(await exchangeToken('jwt', f)).toBe('at');
    const body = JSON.parse(f.mock.calls[0][1].body);
    expect(body.grant_type).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(body.assertion).toBe('jwt');
    expect(body.federation_rule_id).toMatch(/^fdrl_/);
  });

  it('prints the API error on failure without leaking the jwt', async () => {
    const f = vi.fn(async () => ({ ok: false, status: 400, text: async () => '{"error":"bad jwt SECRETJWT"}' }));
    await expect(exchangeToken('SECRETJWT', f)).rejects.toThrow(/400.*bad jwt \*\*\*/);
  });

  it('fails when OIDC is unavailable', async () => {
    await expect(fetchOidcToken({})).rejects.toThrow(/id-token: write/);
  });

  it('main masks tokens and writes GITHUB_ENV', async () => {
    const envFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wif-')), 'env');
    const f = vi.fn(async (url) => (String(url).includes('oauth') ? ok({ access_token: 'AT' }) : ok({ value: 'JWT' })));
    const log = vi.fn();
    await main(
      { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://x/y?a=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't', GITHUB_ENV: envFile },
      { fetchImpl: f, log }
    );
    expect(fs.readFileSync(envFile, 'utf8')).toBe('ANTHROPIC_ACCESS_TOKEN=AT\n');
    expect(log).toHaveBeenCalledWith('::add-mask::AT');
    expect(f.mock.calls[0][0]).toContain('audience=');
  });

  it('main sets exitCode on failure', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = 0;
    await main({}, {});
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    err.mockRestore();
  });
});
