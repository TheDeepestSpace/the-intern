#!/usr/bin/env node
// Generates .github/workflows/<agent>.yml for every scheduled LLM agent in
// agentic.yaml (a `schedule` trigger with `prompt`/`prompt_file`) from
// scripts/templates/scheduled-llm-session.yml. GitHub Actions needs the cron,
// timeout and concurrency group as literals, so the workflow files are
// collateral of agentic.yaml: never edit them by hand.
//
//   node scripts/generate-schedule-workflows.js          write the files
//   node scripts/generate-schedule-workflows.js --check  exit 1 if any is stale
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { loadSpecFile, parseDuration } = require('./lib/agentic-yaml');

const ROOT = path.join(__dirname, '..');
const TEMPLATE = path.join(__dirname, 'templates', 'scheduled-llm-session.yml');
const OUT_DIR = path.join(ROOT, '.github', 'workflows');

function isLlmSchedule(agent) {
  return Boolean(agent.trigger.schedule) && !agent.job && Boolean(agent.prompt || agent.prompt_file);
}

function render(name, agent, template, defaults = {}) {
  if (!agent.concurrency) throw new Error(`${name}: scheduled LLM agents must set \`concurrency\``);
  const slug = name.replace(/_/g, '-');
  const vars = {
    AGENT: name,
    SLUG: slug,
    TITLE: name.replace(/_/g, ' '),
    CRON: agent.trigger.schedule.cron,
    TIMEOUT_MINUTES: String(parseDuration(agent.timeout ?? defaults.timeout ?? '360m') / 60),
    CONCURRENCY: agent.concurrency,
  };
  // `# {{#SAVE_REPORT}}` … `# {{/SAVE_REPORT}}` marker lines delimit blocks kept
  // only for agents with `save_report` (the markers themselves never appear).
  const keep = Boolean(agent.save_report);
  const templ = template.replace(/^[ \t]*# \{\{#SAVE_REPORT\}\}\n([\s\S]*?)^[ \t]*# \{\{\/SAVE_REPORT\}\}\n/gm, (m, inner) => (keep ? inner : ''));
  vars.REPORT_BRANCH = agent.save_report || '';
  const body = templ.replace(/__([A-Z_]+)__/g, (m, k) => {
    if (!(k in vars)) throw new Error(`unknown template variable ${m}`);
    return vars[k];
  });
  const header = `# GENERATED FILE — DO NOT EDIT.\n# Source: agentic.yaml agent \`${name}\` + scripts/templates/scheduled-llm-session.yml\n# Regenerate with: node scripts/generate-schedule-workflows.js\n\n`;
  return { file: `${slug}.yml`, text: header + body };
}

function generateAll(spec = loadSpecFile()) {
  const template = fs.readFileSync(TEMPLATE, 'utf8');
  return Object.entries(spec.agents).filter(([, a]) => isLlmSchedule(a)).map(([n, a]) => render(n, a, template, spec.defaults));
}

if (require.main === module) {
  const check = process.argv.includes('--check');
  let stale = 0;
  for (const { file, text } of generateAll()) {
    const target = path.join(OUT_DIR, file);
    const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
    if (current === text) continue;
    if (check) { console.error(`stale: .github/workflows/${file}`); stale++; } else { fs.writeFileSync(target, text); console.log(`wrote .github/workflows/${file}`); }
  }
  if (stale) { console.error('Run: node scripts/generate-schedule-workflows.js'); process.exit(1); }
}

module.exports = { generateAll, isLlmSchedule };
