// GitHub Actions OIDC verification (RS256 against GitHub's JWKS). Callers pin
// the audience and the exact workflow (repository, repository_id, workflow_ref,
// job_workflow_ref) so a token minted by any other repo, workflow, branch or
// audience is rejected. Used by the Fly broker (./fly.js).
//
// Nothing is shared between the repo and the worker: there is no key to leak
// or rotate. Error messages never contain the token and are safe to log.

export const OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
export const OIDC_JWKS_URL = `${OIDC_ISSUER}/.well-known/jwks`;
const SKEW_S = 60;
const JWKS_TTL_MS = 60 * 60 * 1000;
// An unknown kid re-fetches the JWKS at most this often, so forged tokens
// can't turn every request into a JWKS fetch.
const JWKS_REFETCH_MIN_MS = 60 * 1000;
const JWKS_FETCH_TIMEOUT_MS = 5000;

let jwks = { keys: new Map(), fetchedAt: 0 };

// Test hook: forget cached keys.
export function resetActionsOidcCache() {
  jwks = { keys: new Map(), fetchedAt: 0 };
}

export class OidcError extends Error {}

function b64urlBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlJson(s) {
  try {
    const v = JSON.parse(new TextDecoder().decode(b64urlBytes(s)));
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v;
  } catch {
    throw new OidcError('malformed token');
  }
}

async function loadJwks(now) {
  const res = await fetch(OIDC_JWKS_URL, { signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new OidcError(`JWKS fetch failed (${res.status})`);
  const body = await res.json();
  const keys = new Map();
  for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
    if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string' || !jwk.n || !jwk.e) continue;
    if (jwk.use && jwk.use !== 'sig') continue;
    if (jwk.alg && jwk.alg !== 'RS256') continue;
    try {
      const key = await crypto.subtle.importKey(
        'jwk',
        { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      keys.set(jwk.kid, key);
    } catch {
      // Skip keys WebCrypto won't import.
    }
  }
  jwks = { keys, fetchedAt: now };
}

async function keyFor(kid, now) {
  if (!jwks.fetchedAt || now - jwks.fetchedAt > JWKS_TTL_MS) await loadJwks(now);
  else if (!jwks.keys.has(kid) && now - jwks.fetchedAt > JWKS_REFETCH_MIN_MS) await loadJwks(now);
  const key = jwks.keys.get(kid);
  if (!key) throw new OidcError('unknown kid');
  return key;
}

// expect: { audience, repository, repositoryId, workflowRef, events?: [..] }.
// Returns the verified claims, or throws OidcError.
export async function verifyActionsOidc(authorization, expect, { now = Date.now() } = {}) {
  const m = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(authorization || ''));
  if (!m) throw new OidcError('missing or malformed bearer token');
  const [, h, p, s] = m;
  const header = b64urlJson(h);
  if (header.alg !== 'RS256') throw new OidcError('unsupported alg');
  if (typeof header.kid !== 'string' || !header.kid) throw new OidcError('missing kid');
  const key = await keyFor(header.kid, now);
  let ok = false;
  try {
    ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(s), new TextEncoder().encode(`${h}.${p}`));
  } catch {
    ok = false;
  }
  if (!ok) throw new OidcError('bad signature');

  const c = b64urlJson(p);
  const t = Math.floor(now / 1000);
  if (c.iss !== OIDC_ISSUER) throw new OidcError('wrong iss');
  const audOk = Array.isArray(c.aud) ? c.aud.length === 1 && c.aud[0] === expect.audience : c.aud === expect.audience;
  if (!audOk) throw new OidcError('wrong aud');
  if (!Number.isFinite(c.exp) || t > c.exp + SKEW_S) throw new OidcError('expired');
  if (c.nbf !== undefined && (!Number.isFinite(c.nbf) || t < c.nbf - SKEW_S)) throw new OidcError('not yet valid');
  if (c.iat !== undefined && (!Number.isFinite(c.iat) || c.iat > t + SKEW_S)) throw new OidcError('issued in the future');
  if (c.repository !== expect.repository) throw new OidcError('wrong repository');
  if (expect.repositoryId && String(c.repository_id ?? '') !== String(expect.repositoryId)) throw new OidcError('wrong repository_id');
  if (c.workflow_ref !== expect.workflowRef) throw new OidcError('wrong workflow_ref');
  if (c.job_workflow_ref !== expect.workflowRef) throw new OidcError('wrong job_workflow_ref');
  if (expect.events && !expect.events.includes(c.event_name)) throw new OidcError('wrong event_name');
  if (!/^[0-9]{1,20}$/.test(String(c.run_id ?? ''))) throw new OidcError('missing run_id');
  if (!/^[0-9]{1,6}$/.test(String(c.run_attempt ?? ''))) throw new OidcError('missing run_attempt');
  return c;
}
