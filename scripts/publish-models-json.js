// Publishes models.json ({ updated, backends: { claude: [...], codex: [...] } })
// to the orphan `models` branch of this (public) repo so browser consumers
// (specage's threads UI) can fetch
// https://raw.githubusercontent.com/TheDeepestSpace/the-intern/models/models.json
// Schema is documented in README.md ("models.json"). Never publishes an
// empty/invalid result: any failure leaves the previous branch untouched.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync, execFileSync } = require('child_process');
const { fetchModels } = require('./update-model-list.js');

const KNOWN_BACKENDS = ['claude', 'codex'];
const MANUAL_CODEX = path.join(__dirname, 'codex-models.manual.json');

// Backend names come from agentic.yaml: only known backends it mentions.
function backendsFromAgentic(yamlText) {
  return KNOWN_BACKENDS.filter((b) => new RegExp(`\\b${b}\\b`).test(yamlText));
}

// Codex models from `codex debug models` JSON ({models:[{slug,visibility}]}),
// keeping only user-selectable ("list") entries.
function parseCodexCatalog(json) {
  const data = typeof json === 'string' ? JSON.parse(json) : json;
  return (data.models || []).filter((m) => m && m.slug && m.visibility === 'list').map((m) => m.slug);
}

function loadCodexModels({ run = () => execSync('codex debug models', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }), manualPath = MANUAL_CODEX } = {}) {
  try {
    const ids = parseCodexCatalog(run());
    if (ids.length) return { models: ids, source: 'codex-cli' };
  } catch { /* fall through to manual list */ }
  const manual = JSON.parse(fs.readFileSync(manualPath, 'utf8'));
  return { models: manual.models, source: 'manual' };
}

function buildModelsJson({ backends, claudeModels, codexModels, now = new Date() }) {
  const out = { updated: now.toISOString(), backends: {} };
  for (const b of backends) {
    if (b === 'claude') out.backends.claude = claudeModels;
    else if (b === 'codex') out.backends.codex = codexModels;
  }
  return out;
}

// Throws if the document doesn't match the documented schema.
function validateModelsJson(doc) {
  if (!doc || typeof doc !== 'object') throw new Error('models.json must be an object');
  if (typeof doc.updated !== 'string' || Number.isNaN(Date.parse(doc.updated))) throw new Error('"updated" must be an ISO8601 string');
  if (!doc.backends || typeof doc.backends !== 'object' || Array.isArray(doc.backends)) throw new Error('"backends" must be an object');
  const names = Object.keys(doc.backends);
  if (!names.length) throw new Error('"backends" must not be empty');
  for (const n of names) {
    const list = doc.backends[n];
    if (!Array.isArray(list) || !list.length) throw new Error(`backends.${n} must be a non-empty array`);
    if (list.some((id) => typeof id !== 'string' || !id)) throw new Error(`backends.${n} must contain non-empty strings`);
    if (new Set(list).size !== list.length) throw new Error(`backends.${n} contains duplicates`);
  }
  return doc;
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// Replaces the `models` branch with a single fresh orphan commit.
function publish(doc, { remoteUrl, branch = 'models' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'models-json-'));
  try {
    git(['init', '-q'], dir);
    git(['config', 'user.name', 'the-intern-bot[bot]'], dir);
    git(['config', 'user.email', '308992161+the-intern-bot[bot]@users.noreply.github.com'], dir);
    git(['checkout', '-q', '--orphan', branch], dir);
    fs.writeFileSync(path.join(dir, 'models.json'), `${JSON.stringify(doc, null, 2)}\n`);
    git(['add', 'models.json'], dir);
    git(['commit', '-q', '-m', 'Update models.json'], dir);
    git(['push', '-q', '--force', remoteUrl, `${branch}:refs/heads/${branch}`], dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main(env = process.env, deps = {}) {
  const { fetchModelsFn = fetchModels, publishFn = publish, loadCodexFn = loadCodexModels } = deps;
  if (!env.ANTHROPIC_ACCESS_TOKEN) { console.error('::error::ANTHROPIC_ACCESS_TOKEN is required.'); process.exitCode = 1; return; }
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) { console.error('::error::GITHUB_TOKEN and GITHUB_REPOSITORY are required.'); process.exitCode = 1; return; }
  try {
    const claude = (await fetchModelsFn(env.ANTHROPIC_ACCESS_TOKEN)).map((m) => m.id).sort();
    const codex = loadCodexFn();
    if (codex.source === 'manual') console.warn('::warning::codex catalog unavailable; using manual list.');
    const backends = backendsFromAgentic(fs.readFileSync(path.join(__dirname, '..', 'agentic.yaml'), 'utf8'));
    const doc = validateModelsJson(buildModelsJson({ backends, claudeModels: claude, codexModels: codex.models }));
    const remoteUrl = `https://x-access-token:${env.GITHUB_TOKEN}@github.com/${env.GITHUB_REPOSITORY}.git`;
    publishFn(doc, { remoteUrl });
    console.log(`Published models.json (${Object.entries(doc.backends).map(([k, v]) => `${k}: ${v.length}`).join(', ')}).`);
  } catch (err) {
    console.error(`::error::models.json not published: ${String(err.message).replace(/x-access-token:[^@]+@/g, 'x-access-token:***@')}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { backendsFromAgentic, parseCodexCatalog, loadCodexModels, buildModelsJson, validateModelsJson, publish, main };
