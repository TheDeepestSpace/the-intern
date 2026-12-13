const fs = require('fs');
const { SECRET_NAME_RE, FORBIDDEN_SECRET_NAMES } = require('./lib/agentic');

// Materializes the owner-requested secrets (issue #345) for the agent
// session. Runs in dispatcher.yml's trusted root context, the only place that
// ever sees `toJSON(secrets)`:
//   - REQUESTED_SECRETS: comma-separated names, already authorized by
//     resolve-agent.js (authorizeSecrets); re-validated here anyway
//     (fail closed on anything that shouldn't have gotten this far).
//   - SECRETS_CONTEXT: the workflow's `toJSON(secrets)` object.
//   - OUT_FILE (/tmp/agent-secrets.env): `export NAME='value'` lines, mode
//     0600, sourced by run_as_dev.sh so only the requested names reach the
//     agent's environment.
//   - VALUES_FILE (/tmp/agent-secrets.values.json): name -> value, mode 0600,
//     root-only; read back exclusively by manage-run-log.js to redact the
//     values from the persisted run log (#335). Never chowned to dev.
// Secret VALUES are never written to stdout/stderr or $GITHUB_OUTPUT — only
// names. A requested name that doesn't exist is a warning, not a failure: the
// session still runs and the missing env var surfaces there.

// Single-quote shell escaping: closes the quote, emits an escaped quote,
// reopens — safe for any byte sequence including newlines.
const shellQuote = v => `'${String(v).replace(/'/g, "'\\''")}'`;

function prepare(env = process.env) {
  const requested = [...new Set(String(env.REQUESTED_SECRETS || '').split(',').map(s => s.trim()).filter(Boolean))];
  const outFile = env.OUT_FILE || '/tmp/agent-secrets.env';
  const valuesFile = env.VALUES_FILE || '/tmp/agent-secrets.values.json';
  if (!requested.length) {
    console.log('No secrets requested; nothing to prepare.');
    return { injected: [], missing: [] };
  }
  let ctx;
  try {
    ctx = JSON.parse(env.SECRETS_CONTEXT || '');
  } catch (e) {
    throw new Error('SECRETS_CONTEXT is not valid JSON');
  }
  if (ctx === null || typeof ctx !== 'object' || Array.isArray(ctx)) throw new Error('SECRETS_CONTEXT must be a JSON object');

  const injected = [];
  const missing = [];
  const lines = [];
  const values = {};
  for (const name of requested) {
    // Names were validated upstream; anything else reaching this trusted step
    // means a hole somewhere, so fail the run rather than inject.
    if (!SECRET_NAME_RE.test(name) || FORBIDDEN_SECRET_NAMES.includes(name)) {
      throw new Error('refusing to inject a secret whose name failed validation');
    }
    const v = ctx[name];
    if (typeof v !== 'string' || v === '') {
      missing.push(name);
      continue;
    }
    lines.push(`export ${name}=${shellQuote(v)}`);
    values[name] = v;
    injected.push(name);
  }
  // Exclusive create: unlink any pre-existing path (dev may have planted a
  // file or symlink in /tmp), then 'wx' fails rather than writing through one.
  for (const [f, data] of [[outFile, lines.length ? `${lines.join('\n')}\n` : ''], [valuesFile, JSON.stringify(values)]]) {
    fs.rmSync(f, { force: true });
    fs.writeFileSync(f, data, { mode: 0o600, flag: 'wx' });
  }
  // Record only the names actually injected for the prompt (assemble-prompt.js).
  if (env.AGENT_FILE && fs.existsSync(env.AGENT_FILE)) {
    const agent = JSON.parse(fs.readFileSync(env.AGENT_FILE, 'utf8'));
    agent.injected_secrets = injected;
    fs.writeFileSync(env.AGENT_FILE, JSON.stringify(agent));
  }
  if (injected.length) console.log(`Prepared secrets for the agent session: ${injected.join(', ')}`);
  if (missing.length) console.warn(`::warning::Requested secrets not present in this repository/org: ${missing.join(', ')}`);
  return { injected, missing };
}

if (require.main === module) {
  try {
    prepare();
  } catch (err) {
    console.error(`::error::prepare-agent-secrets: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { prepare, shellQuote };
