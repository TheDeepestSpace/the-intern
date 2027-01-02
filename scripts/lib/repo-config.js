'use strict';
// Per-repo the-intern config: `.the-intern/config.yaml`, read only from the
// repo's default branch (a PR cannot change it until merged). One file, one
// key per feature (the-intern/docs/repo-config.md):
//
//   version: 1
//   schedules: [ ...jobs... ]   # cross-repo scheduled jobs (docs/repo-schedules.md)
//   fly: { org: <slug> }        # Fly.io broker (docs/fly-broker.md)
//
// Only the envelope is checked here; each feature validates its own key
// (lib/repo-schedules.js for `schedules`, worker/src/fly.js for `fly`), so a
// mistake in one key never disables another. Unknown top-level keys are
// errors (fail closed, like every other the-intern config).
const YAML = require('yaml');

const CONFIG_PATH = '.the-intern/config.yaml';
// Legacy location of `schedules` (before config.yaml): still read, with a
// deprecation warning, when config.yaml is absent.
const LEGACY_SCHEDULES_PATH = '.the-intern/schedules.yaml';
const TOP_KEYS = ['version', 'schedules', 'fly'];

// Returns { config, errors }: config is the parsed mapping (null on error).
function parseRepoConfig(text) {
  let doc;
  try {
    doc = YAML.parse(text);
  } catch (e) {
    return { config: null, errors: [`invalid YAML: ${e.message.split('\n')[0]}`] };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { config: null, errors: ['top level must be a mapping'] };
  const errors = [];
  for (const k of Object.keys(doc)) if (!TOP_KEYS.includes(k)) errors.push(`unknown top-level key "${k}"`);
  if (doc.version !== 1) errors.push('version must be 1');
  return errors.length ? { config: null, errors } : { config: doc, errors: [] };
}

module.exports = { CONFIG_PATH, LEGACY_SCHEDULES_PATH, TOP_KEYS, parseRepoConfig };
