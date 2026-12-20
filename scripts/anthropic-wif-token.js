// Exchanges the GitHub Actions OIDC token for a short-lived Anthropic access
// token via Workload Identity Federation (no long-lived API key), masks it,
// and exposes it as the step output `access_token` (not GITHUB_ENV, so only steps that reference it get it).
// Requires `permissions: id-token: write` on the job.
const fs = require('fs');

const AUDIENCE = 'https://api.anthropic.com';
const TOKEN_URL = 'https://api.anthropic.com/v1/oauth/token';
// Identifiers, not secrets.
const DEFAULT_IDS = {
  federation_rule_id: 'fdrl_018Ds9DDhkXd7fqG5VrWTYdr',
  organization_id: 'fc1a2949-7d8f-801c-8000-05814fdc109b',
  service_account_id: 'svac_01Tyb5yXEFiFKGet45jV49GE',
  workspace_id: 'wrkspc_01UvN6GM2oG4Co2zBPBDBd1s',
};

async function fetchOidcToken(env, fetchImpl = fetch) {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new Error('GitHub OIDC is unavailable (job needs `permissions: id-token: write`)');
  }
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', AUDIENCE);
  const res = await fetchImpl(url.toString(), {
    headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  if (!res.ok) throw new Error(`GitHub OIDC token request failed (${res.status})`);
  const { value } = await res.json();
  if (!value) throw new Error('GitHub OIDC response had no token');
  return value;
}

// Never includes the JWT or access token in errors.
async function exchangeToken(jwt, fetchImpl = fetch, ids = DEFAULT_IDS) {
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
      ...ids,
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Anthropic token exchange failed (${res.status}): ${text.split(jwt).join('***')}`);
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('Anthropic token exchange returned non-JSON'); }
  if (!data.access_token) throw new Error(`Anthropic token exchange returned no access_token`);
  return data.access_token;
}

async function main(env = process.env, deps = {}) {
  const { fetchImpl = fetch, log = console.log } = deps;
  try {
    const jwt = await fetchOidcToken(env, fetchImpl);
    log(`::add-mask::${jwt}`);
    const token = await exchangeToken(jwt, fetchImpl);
    log(`::add-mask::${token}`);
    if (!env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is not set');
    fs.appendFileSync(env.GITHUB_OUTPUT, `access_token=${token}\n`);
    log('Obtained Anthropic access token via WIF.');
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { fetchOidcToken, exchangeToken, main, DEFAULT_IDS };
