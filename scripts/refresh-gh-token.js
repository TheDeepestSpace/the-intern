// Background loop for the agent-running jobs in dispatcher.yml, specage.yml
// and telegram-session.yml (issue #145). GitHub installation tokens are
// hard-capped at 1hr and can't be refreshed by re-exporting GH_TOKEN
// mid-step — env vars are inherited once when the long-running agent CLI
// (claude -p / codex exec) spawns, not re-read afterward. Instead, this
// rewrites the dev user's on-disk `gh` credential store every ~30min: `gh`
// and git (via `gh auth setup-git`'s credential helper, already configured
// before this loop starts) both re-read it fresh on every invocation.
//
// Runs as the job's own (root) user — never as dev, the same untrusted
// context the agent CLI runs in — so APP_ID/APP_PRIVATE_KEY never reach it;
// only the minted token crosses that boundary, and only via an env var
// (never argv, which `ps` would expose to the dev user).
const fs = require('fs');
const { execFileSync } = require('child_process');
const { getInstallationToken, getPrivateKey, parseAccess } = require('./mint-installation-token.js');

const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Re-mints with exactly the same ACCESS list (resolved from agentic.yaml) the
// initial "Mint installation token" step used, so the refreshed token keeps
// the same scope — never wider, never narrower.
async function mintToken(env = process.env) {
  const appId = env.APP_ID;
  const privateKey = getPrivateKey(env);
  if (!appId || !privateKey) {
    throw new Error('APP_ID and APP_PRIVATE_KEY are required to refresh the installation token');
  }
  const access = parseAccess(env.ACCESS);
  if (access === undefined) {
    throw new Error('ACCESS (the resolved agentic.yaml access list) is required to refresh the installation token');
  }

  // PERMISSIONS (optional, JSON) mirrors mint-installation-token.js: a caller
  // that minted the initial token with explicit permissions (e.g. the
  // security researcher's contents-read-only token) must get the same ones on
  // every refresh, not the wider set derived from ACCESS.
  let permissions;
  if (env.PERMISSIONS) {
    try {
      permissions = JSON.parse(env.PERMISSIONS);
    } catch (e) {
      throw new Error(`Invalid PERMISSIONS: not valid JSON (${e.message})`);
    }
  }

  return getInstallationToken({
    appId,
    privateKey,
    installationId: env.INSTALLATION_ID,
    targetRepo: env.TARGET_REPO,
    access,
    permissions,
  });
}

// The agent user whose on-disk gh credential store gets refreshed. 'dev' is
// the legacy default; the agent workflows pass AGENT_USER (issue #421).
function agentUser(env = process.env) {
  return env.AGENT_USER || 'dev';
}

// `su`'s `-c` argument here is a fixed literal, never built from the token —
// the token only ever flows through the child's environment, so it can't
// leak via a `ps` listing of argv. stderr is captured (not ignored) so a
// failed `gh auth login` is diagnosable.
function applyToken(token, { env = process.env, exec = execFileSync } = {}) {
  console.log(`::add-mask::${token}`);
  const path = env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  exec('su', [agentUser(env), '-c', 'echo "$REFRESHED_GH_TOKEN" | gh auth login --with-token'], {
    // Allowlisted, not spread from `env` — `su` without `-` preserves the
    // caller's environment, so spreading root's env here would hand
    // APP_ID/APP_PRIVATE_KEY straight to the dev user.
    env: { PATH: path, REFRESHED_GH_TOKEN: token },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
}

// Proves the on-disk credential store works the way the agent will use it:
// as the agent user, with no GH_TOKEN in env, `gh api` must report push
// permission on the target repo. Throws otherwise.
function verifyToken({ env = process.env, exec = execFileSync } = {}) {
  const repo = env.TARGET_REPO;
  if (!repo) return;
  const path = env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  const out = exec('su', [agentUser(env), '-c', 'gh api "repos/$VERIFY_REPO" --jq .permissions.push'], {
    env: { PATH: path, VERIFY_REPO: repo },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 30000,
  });
  if (String(out === undefined ? 'true' : out).trim() !== 'true') {
    throw new Error(`verification failed: permissions.push=${String(out).trim()} on ${repo}`);
  }
}

// Appends to a root-owned log (the agent runs as dev and can't clobber it).
function logLine(env, msg) {
  console.log(msg);
  const file = env.REFRESH_LOG_FILE;
  if (!file) return;
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} ${msg}\n`, { mode: 0o600 });
  } catch {
    // best-effort
  }
}

// One refresh cycle: mint, apply, verify; retries immediately-ish on failure.
async function refreshOnce({ env = process.env, exec = execFileSync, attempts = 3, retryDelayMs = 5000 } = {}) {
  let lastErr;
  for (let n = 1; n <= attempts; n++) {
    try {
      const token = await mintToken(env);
      applyToken(token, { env, exec });
      verifyToken({ env, exec });
      logLine(env, `Refreshed and verified installation token for the dev user's gh credential store (attempt ${n}).`);
      return true;
    } catch (err) {
      lastErr = err;
      const stderr = err && err.stderr ? ` | stderr: ${String(err.stderr).trim()}` : '';
      logLine(env, `::warning::Background token refresh attempt ${n}/${attempts} failed: ${err.message}${stderr}`);
      if (n < attempts) await sleep(retryDelayMs);
    }
  }
  logLine(env, `::error::Background token refresh failed after ${attempts} attempts: ${lastErr.message}`);
  return false;
}

async function runLoop({ intervalMs = DEFAULT_INTERVAL_MS, maxIterations = Infinity, env = process.env, exec = execFileSync, retryDelayMs } = {}) {
  for (let i = 0; i < maxIterations; i++) {
    await sleep(intervalMs);
    const ok = await refreshOnce({ env, exec, retryDelayMs: retryDelayMs === undefined ? 5000 : retryDelayMs });
    if (!ok) {
      // Retry sooner than the next full interval; the old token may be about to expire.
      await sleep(Math.min(intervalMs, 60000));
      await refreshOnce({ env, exec, retryDelayMs: retryDelayMs === undefined ? 5000 : retryDelayMs });
    }
  }
}

module.exports = { mintToken, applyToken, verifyToken, refreshOnce, runLoop, agentUser };

if (require.main === module) {
  runLoop().catch((err) => {
    console.error(`Background token refresher crashed: ${err.message}`);
    process.exitCode = 1;
  });
}
