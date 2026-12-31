// dispatcher.yml runs the resolved custom image as a raw GitHub Actions job —
// it never shells out to the devcontainer CLI or `docker run`, so none of
// devcontainer.json's fields apply automatically. `postStartCommand` got this
// treatment in run-devcontainer-poststart.js (issue #207); `containerEnv`
// needs the same treatment (issue #222) so that values like svsch's
// `SVSCH_LOCAL_NO_VIDEO=1` actually reach the dispatched session instead of
// being silently dropped.
//
// Unlike postStartCommand, `containerEnv` has only one spec-legal shape: a
// flat `{ [key: string]: string }` map — no array/object-of-commands
// variants to normalize.
//
// Resolved vars are written as `export` lines to a root-owned file that only
// the agent user's shells source. They deliberately never reach $GITHUB_ENV or
// a root process: the values are target-repo-authored, and later root steps
// hold secrets and trust env vars such as TRUSTED_DIR (issue #421). Every
// failure mode here (missing file, malformed JSON, unsupported shape,
// unsupported variable, non-string value) is non-fatal by design, matching
// run-devcontainer-poststart.js: a broken devcontainer.json in some target
// repo must not be able to take down dispatch.
const fs = require('fs');
const path = require('path');
const {
  DEVCONTAINER_RELATIVE_PATH,
  parseJsonc,
  substituteVariables,
  shellQuote,
} = require('./run-devcontainer-poststart');
const { readAgentFile } = require('./lib/agent-file.js');

// Names a devcontainer.json may never set: search-path/interpreter-hijack vars
// and GitHub Actions'/npm's own control vars. Only the agent user sees these
// exports, so this is defense in depth for the agent session itself.
const UNSAFE_ENV_VAR_NAMES = new Set([
  'PATH',
  // Bash readonly names: assigning one aborts a `set -e` script.
  'UID',
  'EUID',
  'PPID',
  'SHELLOPTS',
  'BASHOPTS',
  'BASH_VERSINFO',
  // Integer-valued Bash variables: a non-numeric value aborts sourcing.
  'OPTIND',
  'HISTCMD',
  'RANDOM',
  'SRANDOM',
  'HOME',
  'IFS',
  'ENV',
  'BASH_ENV',
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'PERL5LIB',
  'PERL5OPT',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'PYTHONHOME',
  'RUBYOPT',
  'RUBYLIB',
  'GEM_PATH',
  'GEM_HOME',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CURL_CA_BUNDLE',
]);
const UNSAFE_ENV_VAR_PREFIXES = ['GITHUB_', 'RUNNER_', 'NPM_CONFIG_'];

function isUnsafeEnvVarName(key) {
  const upper = key.toUpperCase();
  return UNSAFE_ENV_VAR_NAMES.has(upper) || UNSAFE_ENV_VAR_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

// Runs each value through the same substituteVariables() used for
// postStartCommand, so ${containerWorkspaceFolder} etc. resolve consistently.
// Unsafe names, non-string values, and values referencing unsupported
// host-side variables are all skipped (never silently pass a literal
// placeholder, a non-string, or a dangerous name through), leaving
// `resolved` containing only the vars safe to export.
function resolveContainerEnv(containerEnv, workspaceFolder) {
  // Null prototype so a `__proto__` key is stored like any other.
  const resolved = Object.create(null);
  const skipped = [];
  for (const [key, value] of Object.entries(containerEnv)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      skipped.push({ key, reason: 'invalid-name' });
      continue;
    }
    if (isUnsafeEnvVarName(key)) {
      skipped.push({ key, reason: 'unsafe-variable-name' });
      continue;
    }
    if (typeof value !== 'string') {
      skipped.push({ key, reason: 'non-string-value' });
      continue;
    }
    const result = substituteVariables(value, workspaceFolder);
    if (!result.ok) {
      skipped.push({ key, reason: 'unsupported-variable', unsupported: result.unsupported });
      continue;
    }
    resolved[key] = result.value;
  }
  return { resolved, skipped };
}

// Single-quoted so values are never expanded. Names that aren't shell
// identifiers, or are bash readonly, are rejected by resolveContainerEnv().
function formatExports(resolved) {
  return Object.entries(resolved)
    .map(([key, value]) => `export ${key}=${shellQuote(value)}\n`)
    .join('');
}

function run({ targetDir, devcontainerPath, envFilePath, log = console.log, warn = console.warn } = {}) {
  const filePath = devcontainerPath || path.join(targetDir, DEVCONTAINER_RELATIVE_PATH);

  let raw;
  try {
    // Repo content read as root: a committed symlink must not be followed.
    raw = readAgentFile(filePath, { maxBytes: 1024 * 1024 });
  } catch (err) {
    if (err.code === 'ENOENT') log(`No devcontainer.json found at ${filePath}; skipping containerEnv.`);
    else warn(`::warning::${err.message}; skipping containerEnv.`);
    return { loaded: false, reason: 'missing-file' };
  }

  let parsed;
  try {
    parsed = parseJsonc(raw);
  } catch (err) {
    warn(`::warning::Failed to parse ${filePath} as JSONC (${err.message}); skipping containerEnv.`);
    return { loaded: false, reason: 'parse-error' };
  }

  const containerEnv = parsed && parsed.containerEnv;
  if (containerEnv === undefined || containerEnv === null) {
    log(`No containerEnv in ${filePath}; nothing to load.`);
    return { loaded: false, reason: 'no-container-env' };
  }

  if (typeof containerEnv !== 'object' || Array.isArray(containerEnv)) {
    warn(`::warning::Unsupported containerEnv shape in ${filePath} (expected a flat string map); skipping.`);
    return { loaded: false, reason: 'unsupported-shape' };
  }

  const { resolved, skipped } = resolveContainerEnv(containerEnv, targetDir);

  for (const item of skipped) {
    if (item.reason === 'unsafe-variable-name') {
      warn(
        `::warning::containerEnv.${item.key} is a reserved/execution-control variable name and can never be ` +
          'set via devcontainer.json; skipping.'
      );
    } else if (item.reason === 'invalid-name') {
      warn(`::warning::containerEnv key ${JSON.stringify(item.key)} is not a valid variable name; skipping.`);
    } else if (item.reason === 'unsupported-variable') {
      warn(
        `::warning::containerEnv.${item.key} references unsupported variable(s) ${item.unsupported.join(', ')} ` +
          '— these are host-side devcontainer concepts with no meaning in this container; skipping.'
      );
    } else {
      warn(`::warning::containerEnv.${item.key} is not a string; skipping.`);
    }
  }

  const keys = Object.keys(resolved);
  if (keys.length === 0) {
    return { loaded: true, ok: skipped.length === 0, keys: [] };
  }

  const envFile = envFilePath || (process.env.RUN_DIR && path.join(process.env.RUN_DIR, 'container-env.sh'));
  if (!envFile) {
    warn('::warning::RUN_DIR is not set; cannot export containerEnv variables.');
    return { loaded: true, ok: false, keys: [] };
  }

  fs.writeFileSync(envFile, formatExports(resolved));
  fs.chmodSync(envFile, 0o644);
  log(`Loaded containerEnv vars: ${keys.join(', ')}`);
  return { loaded: true, ok: skipped.length === 0, keys };
}

module.exports = {
  isUnsafeEnvVarName,
  resolveContainerEnv,
  formatExports,
  run,
};

if (require.main === module) {
  const targetDir = process.env.TARGET_DIR;
  if (!targetDir) {
    console.warn('::warning::TARGET_DIR is not set; skipping devcontainer containerEnv.');
    process.exit(0);
  }
  try {
    run({ targetDir });
  } catch (err) {
    console.warn(`::warning::Unexpected error loading devcontainer containerEnv: ${err.message}`);
  }
  process.exit(0);
}
