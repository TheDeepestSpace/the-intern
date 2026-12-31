import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from 'undici';
import { mintToken, applyToken, verifyToken, refreshOnce, runLoop } from '../refresh-gh-token.js';

// A throwaway RSA key generated fresh per test run; only used to exercise the
// signing code path, never a real credential.
const { privateKey: TEST_PRIVATE_KEY_PEM } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('mintToken', () => {
  let originalDispatcher;
  let agent;

  beforeEach(() => {
    originalDispatcher = getGlobalDispatcher();
    agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
  });

  afterEach(() => {
    setGlobalDispatcher(originalDispatcher);
  });

  it('throws when APP_ID/APP_PRIVATE_KEY are missing', async () => {
    await expect(mintToken({ ACCESS: '[{"repo":"acme/widgets","scope":"read/write"}]' })).rejects.toThrow(
      'APP_ID and APP_PRIVATE_KEY are required'
    );
  });

  it('refuses to refresh without the resolved ACCESS list (never a wider token than the initial mint)', async () => {
    await expect(
      mintToken({ APP_ID: '123', APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM, TARGET_REPO: 'acme/widgets' })
    ).rejects.toThrow(/ACCESS/);
  });

  it('re-mints with exactly the ACCESS repos', async () => {
    const client = agent.get('https://api.github.com');
    client
      .intercept({ method: 'GET', path: '/repos/acme/widgets/installation' })
      .reply(200, { id: 555 });
    client
      .intercept({
        method: 'POST',
        path: '/app/installations/555/access_tokens',
        body: (body) =>
          JSON.stringify(JSON.parse(body).repositories) === JSON.stringify(['widgets', 'data']),
      })
      .reply(201, { token: 'ghs_multi' });

    const token = await mintToken({
      APP_ID: '123',
      APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM,
      TARGET_REPO: 'acme/widgets',
      ACCESS: '[{"repo":"acme/widgets","scope":"read/write"},{"repo":"acme/data","scope":"read"}]',
    });

    expect(token).toBe('ghs_multi');
  });

  it("mints an installation-wide token for an ACCESS list containing '*'", async () => {
    const client = agent.get('https://api.github.com');
    client
      .intercept({ method: 'POST', path: '/app/installations/9/access_tokens', body: (body) => body === undefined || body === null })
      .reply(201, { token: 'ghs_unscoped' });

    const token = await mintToken({
      APP_ID: '123',
      APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM,
      INSTALLATION_ID: '9',
      ACCESS: '[{"repo":"*","scope":"read/write"}]',
    });

    expect(token).toBe('ghs_unscoped');
  });
});

describe('applyToken', () => {
  it('logs a mask directive and re-authenticates gh as the dev user, without putting the token in argv', () => {
    const calls = [];
    const exec = (cmd, args, opts) => calls.push({ cmd, args, opts });
    const logs = [];
    const originalLog = console.log;
    console.log = (msg) => logs.push(msg);
    try {
      applyToken('ghs_secret', {
        env: { PATH: '/usr/bin', APP_ID: '123', APP_PRIVATE_KEY: 'dummy-key' },
        exec,
      });
    } finally {
      console.log = originalLog;
    }

    expect(logs).toContain('::add-mask::ghs_secret');
    expect(calls).toHaveLength(1);
    const [{ cmd, args, opts }] = calls;
    expect(cmd).toBe('su');
    expect(args).toEqual(['dev', '-c', 'echo "$REFRESHED_GH_TOKEN" | gh auth login --with-token']);
    expect(args.join(' ')).not.toContain('ghs_secret');
    expect(opts.env.REFRESHED_GH_TOKEN).toBe('ghs_secret');
    expect(opts.env.PATH).toBe('/usr/bin');
    expect(opts.env).not.toHaveProperty('APP_ID');
    expect(opts.env).not.toHaveProperty('APP_PRIVATE_KEY');
  });
});

describe('runLoop', () => {
  let originalDispatcher;
  let agent;

  beforeEach(() => {
    originalDispatcher = getGlobalDispatcher();
    agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
  });

  afterEach(() => {
    setGlobalDispatcher(originalDispatcher);
  });

  it('mints and applies a token once per iteration', async () => {
    const client = agent.get('https://api.github.com');
    client
      .intercept({ method: 'GET', path: '/repos/acme/widgets/installation' })
      .reply(200, { id: 555 })
      .times(2);
    client
      .intercept({ method: 'POST', path: '/app/installations/555/access_tokens' })
      .reply(201, { token: 'ghs_loop' })
      .times(2);

    const calls = [];
    const exec = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return 'true'; };

    await runLoop({
      intervalMs: 0,
      retryDelayMs: 0,
      maxIterations: 2,
      env: { APP_ID: '123', APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM, TARGET_REPO: 'acme/widgets', ACCESS: '[{"repo":"acme/widgets","scope":"read/write"}]' },
      exec,
    });

    // apply + verify per iteration
    expect(calls).toHaveLength(4);
    expect(calls.filter((call) => call.opts.env.REFRESHED_GH_TOKEN === 'ghs_loop')).toHaveLength(2);
  });

  it('logs a warning and keeps going when a single iteration fails', async () => {
    const errors = [];
    const originalError = console.log;
    console.log = (msg) => errors.push(msg);
    const calls = [];
    const exec = (cmd, args, opts) => calls.push({ cmd, args, opts });

    try {
      await runLoop({
        intervalMs: 0,
        maxIterations: 1,
        retryDelayMs: 0,
        env: {}, // missing APP_ID/APP_PRIVATE_KEY
        exec,
      });
    } finally {
      console.log = originalError;
    }

    expect(calls).toHaveLength(0);
    expect(errors.some((msg) => msg.includes('::warning::Background token refresh attempt'))).toBe(true);
  });
});

describe('verifyToken / refreshOnce', () => {
  it('throws when push permission is not true', () => {
    const exec = () => 'false\n';
    expect(() => verifyToken({ env: { TARGET_REPO: 'acme/widgets' }, exec })).toThrow(/permissions.push=false/);
  });

  it('retries until verification passes', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const original = getGlobalDispatcher();
    setGlobalDispatcher(agent);
    const client = agent.get('https://api.github.com');
    client.intercept({ method: 'GET', path: '/repos/acme/widgets/installation' }).reply(200, { id: 555 }).times(2);
    client.intercept({ method: 'POST', path: '/app/installations/555/access_tokens' }).reply(201, { token: 'ghs_x' }).times(2);
    let verifies = 0;
    const exec = (cmd, args) => (args[2].includes('gh api') ? (++verifies === 1 ? 'false' : 'true') : undefined);
    const logs = [];
    const origLog = console.log;
    console.log = (m) => logs.push(m);
    try {
      const ok = await refreshOnce({
        env: { APP_ID: '123', APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM, TARGET_REPO: 'acme/widgets', ACCESS: '[{"repo":"acme/widgets","scope":"read/write"}]' },
        exec,
        retryDelayMs: 0,
      });
      expect(ok).toBe(true);
    } finally {
      console.log = origLog;
      setGlobalDispatcher(original);
    }
    expect(verifies).toBe(2);
    expect(logs.some((m) => m.includes('::warning::') && m.includes('attempt 1/3'))).toBe(true);
  });
});
