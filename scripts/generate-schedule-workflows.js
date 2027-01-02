#!/usr/bin/env node
// Generates .github/workflows/<agent>.yml for EVERY agent in agentic.yaml with
// a `schedule` trigger — scheduled LLM sessions (`prompt`/`prompt_file`, from
// scripts/templates/scheduled-llm-session.yml) and `job:` agents (from
// scripts/templates/jobs/<job>.yml). GitHub Actions needs the cron, timeout,
// concurrency group, permissions and dispatch inputs as literals, so the
// workflow files are collateral of agentic.yaml: never edit them by hand.
//
//   node scripts/generate-schedule-workflows.js          write the files
//   node scripts/generate-schedule-workflows.js --check  exit 1 if any is stale,
//     orphaned, or a schedule workflow exists that is not generated
//
// Also: `npm run generate` / `npm run generate:check`.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const { loadSpecFile, parseDuration } = require('./lib/agentic-yaml');

const ROOT = path.join(__dirname, '..');
const TEMPLATES = path.join(__dirname, 'templates');
const LLM_TEMPLATE = 'scheduled-llm-session.yml';
const OUT_DIR = path.join(ROOT, '.github', 'workflows');
const MARKER = '# GENERATED FILE — DO NOT EDIT.';
// Hand-written workflows allowed to carry an `on.schedule` (not agents).
const NON_AGENT_SCHEDULES = ['ci.yaml'];

function isLlmSchedule(agent) {
  return Boolean(agent.trigger.schedule) && !agent.job && Boolean(agent.prompt || agent.prompt_file);
}
function isJobSchedule(agent) {
  return Boolean(agent.trigger.schedule) && Boolean(agent.job);
}

// `workflow_dispatch:` block (indent 2 under `on:`) from schedule.inputs.
function dispatchBlock(inputs) {
  const entries = Object.entries(inputs || {});
  if (!entries.length) return 'workflow_dispatch: {}';
  const lines = ['workflow_dispatch:', '    inputs:'];
  for (const [name, spec] of entries) {
    lines.push(`      ${name}:`, `        description: ${JSON.stringify(spec.description)}`);
    if (spec.type && spec.type !== 'string') lines.push(`        type: ${spec.type}`);
    lines.push(`        required: ${spec.required === true}`);
    if (spec.default !== undefined) lines.push(`        default: ${JSON.stringify(spec.default)}`);
  }
  return lines.join('\n');
}

const READ_NOTE = {
  HEADER_NOTE: `# output channel is Telegram. Read-only by construction: the token is minted
# with explicit read permissions, so the session cannot push, comment or open
# issues/PRs.`,
  TOKEN_NOTE: `      # Scoped to exactly the one picked repo (ACCESS), with explicit
      # read-only permissions: unlike the derived \`scope: read\` set (which
      # keeps issues/PRs writable so issue agents can report back), this
      # session's only output channel is Telegram, so the token gets no write
      # permission of any kind.`,
  TOKEN_KIND: 'read-only',
  TOKEN_PERMISSIONS: '{"contents":"read","metadata":"read","issues":"read","pull_requests":"read","actions":"read"}',
  ACCESS_NOTE: 'The token is read-only (it cannot push, comment, or open issues/PRs).',
};
// `scope: read/write` on the pick (validator: only a single-project agent):
// contents + pull requests write on that one repo, nothing else.
const WRITE_NOTE = {
  HEADER_NOTE: `# output channel is Telegram plus pull requests on the one picked repo: the
# token is minted with explicit contents + pull-requests write permissions,
# scoped to that repo only (no issues/actions write, no other repo).`,
  TOKEN_NOTE: `      # Scoped to exactly the one picked repo (ACCESS), with explicit
      # permissions: contents + pull requests write (the agent opens ONE PR per
      # run), everything else read-only.`,
  TOKEN_KIND: 'write',
  TOKEN_PERMISSIONS: '{"contents":"write","metadata":"read","issues":"read","pull_requests":"write","actions":"read"}',
  ACCESS_NOTE: 'The token can push branches and open pull requests on this repository only (contents + pull requests write); it cannot touch issues, workflows settings or any other repo.',
};

function varsFor(name, agent, defaults) {
  const slug = name.replace(/_/g, '-');
  const vars = {
    AGENT: name,
    SLUG: slug,
    TITLE: name.replace(/_/g, ' '),
    CRON: agent.trigger.schedule.cron,
    TIMEOUT_MINUTES: String(parseDuration(agent.timeout ?? defaults.timeout ?? '360m') / 60),
    WORKFLOW_DISPATCH: dispatchBlock(agent.trigger.schedule.inputs),
  };
  const writes = ((agent.access || {}).repos || []).some((r) => r.scope === 'read/write');
  Object.assign(vars, writes ? WRITE_NOTE : READ_NOTE);
  if (agent.save_report) vars.REPORT_BRANCH = agent.save_report;
  if (agent.concurrency) vars.CONCURRENCY = agent.concurrency;
  for (const [k, v] of Object.entries(agent.permissions || {})) vars[`PERMISSION_${k.toUpperCase().replace(/-/g, '_')}`] = v;
  return vars;
}

function substitute(template, vars, what) {
  return template.replace(/__([A-Z][A-Z_]*)__/g, (m, k) => {
    if (!(k in vars)) throw new Error(`${what}: unknown or unset template variable ${m}`);
    return vars[k];
  });
}

const LEVEL = { read: 1, write: 2 };
// The generated file must use exactly the secrets and (for jobs) exactly the
// permission levels its agentic.yaml entry declares: the templates keep
// `secrets.*` in their steps, so this is what keeps them honest.
function verify(name, agent, text, isJob) {
  const used = [...new Set([...text.matchAll(/secrets\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]))].filter((s) => s !== 'GITHUB_TOKEN').sort();
  const declared = [...(agent.secrets || [])].sort();
  if (used.join() !== declared.join()) {
    throw new Error(`${name}: workflow uses secrets [${used}] but agentic.yaml declares [${declared}]`);
  }
  if (!isJob) return;
  const max = {};
  const doc = YAML.parse(text);
  for (const perms of [doc.permissions, ...Object.values(doc.jobs).map((j) => j.permissions)]) {
    for (const [k, v] of Object.entries(perms || {})) if ((LEVEL[v] || 0) > (LEVEL[max[k]] || 0)) max[k] = v;
  }
  const want = agent.permissions || {};
  if (JSON.stringify(Object.entries(max).sort()) !== JSON.stringify(Object.entries(want).sort())) {
    throw new Error(`${name}: workflow permissions ${JSON.stringify(max)} != agentic.yaml permissions ${JSON.stringify(want)}`);
  }
}

function render(name, agent, template, templateRel, defaults = {}) {
  const isJob = isJobSchedule(agent);
  if (!isJob && !agent.concurrency) throw new Error(`${name}: scheduled LLM agents must set \`concurrency\``);
  const vars = varsFor(name, agent, defaults);
  // `# {{#SAVE_REPORT}}` … `# {{/SAVE_REPORT}}` marker lines delimit blocks kept
  // only for agents with `save_report` (the markers themselves never appear).
  const keep = Boolean(agent.save_report);
  template = template.replace(/^[ \t]*# \{\{#SAVE_REPORT\}\}\n([\s\S]*?)^[ \t]*# \{\{\/SAVE_REPORT\}\}\n/gm, (m, inner) => (keep ? inner : ''));
  const body = substitute(template, vars, `${name} (${templateRel})`);
  verify(name, agent, body, isJob);
  const header = `${MARKER}\n# Source: agentic.yaml agent \`${name}\` + scripts/templates/${templateRel}\n# Regenerate with: npm run generate\n\n`;
  return { file: `${vars.SLUG}.yml`, text: header + body };
}

function generateAll(spec = loadSpecFile(), templatesDir = TEMPLATES) {
  const out = [];
  for (const [name, agent] of Object.entries(spec.agents)) {
    let rel;
    if (isLlmSchedule(agent)) rel = LLM_TEMPLATE;
    else if (isJobSchedule(agent)) rel = `jobs/${agent.job}.yml`;
    else continue;
    const file = path.join(templatesDir, rel);
    if (!fs.existsSync(file)) throw new Error(`${name}: no workflow template scripts/templates/${rel}`);
    out.push(render(name, agent, fs.readFileSync(file, 'utf8'), rel, spec.defaults));
  }
  return out;
}

// Problems with .github/workflows beyond per-file staleness: schedule
// workflows that aren't generated, and generated files with no agent.
function findProblems(generated, dir = OUT_DIR) {
  const problems = [];
  const names = new Set(generated.map((g) => g.file));
  for (const f of fs.readdirSync(dir).filter((x) => /\.ya?ml$/.test(x))) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const isGenerated = text.startsWith(MARKER);
    if (names.has(f)) {
      const want = generated.find((g) => g.file === f).text;
      if (text !== want) problems.push(`stale: .github/workflows/${f}`);
    } else if (isGenerated) {
      problems.push(`orphaned generated file (no schedule agent): .github/workflows/${f}`);
    } else if (!NON_AGENT_SCHEDULES.includes(f) && Array.isArray(YAML.parse(text)?.on?.schedule)) {
      problems.push(`schedule workflow is not generated from agentic.yaml: .github/workflows/${f}`);
    }
  }
  for (const g of generated) if (!fs.existsSync(path.join(dir, g.file))) problems.push(`missing: .github/workflows/${g.file}`);
  return problems;
}

function main(argv) {
  const generated = generateAll();
  if (argv.includes('--check')) {
    const problems = findProblems(generated);
    for (const p of problems) console.error(p);
    if (problems.length) { console.error('Run: npm run generate (and never hand-edit generated workflows)'); return 1; }
    console.log(`generated workflows up to date (${generated.length})`);
    return 0;
  }
  for (const { file, text } of generated) {
    const target = path.join(OUT_DIR, file);
    if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === text) continue;
    fs.writeFileSync(target, text);
    console.log(`wrote .github/workflows/${file}`);
  }
  return 0;
}

if (require.main === module) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { console.error(e.message); process.exit(1); }
}

module.exports = { generateAll, findProblems, dispatchBlock, isLlmSchedule, isJobSchedule, MARKER };
