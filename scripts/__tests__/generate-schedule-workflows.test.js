import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const YAML = require('yaml');
const { loadSpecFile } = require('../lib/agentic-yaml');
const { loadSpec } = require('../lib/agentic-yaml');
const gen = require('../generate-schedule-workflows');

const ROOT = path.join(__dirname, '..', '..');
const WF = path.join(ROOT, '.github', 'workflows');
const spec = loadSpecFile();
const scheduled = Object.entries(spec.agents).filter(([, a]) => a.trigger.schedule);
const generated = gen.generateAll(spec);

describe('every schedule agent is generated and committed up to date', () => {
  it('one workflow per schedule agent', () => {
    expect(generated.map((g) => g.file).sort()).toEqual(scheduled.map(([n]) => `${n.replace(/_/g, '-')}.yml`).sort());
  });
  it('--check finds no problems in the repo', () => {
    expect(gen.findProblems(generated)).toEqual([]);
  });
  for (const g of generated) {
    it(`${g.file} starts with the DO NOT EDIT header`, () => {
      expect(g.text.startsWith(gen.MARKER)).toBe(true);
    });
  }
});

describe('rendered values come from agentic.yaml', () => {
  for (const [name, agent] of scheduled) {
    it(name, () => {
      const doc = YAML.parse(generated.find((g) => g.file === `${name.replace(/_/g, '-')}.yml`).text);
      expect(doc.on.schedule.map((s) => s.cron)).toEqual([agent.trigger.schedule.cron]);
      const groups = [doc.concurrency, ...Object.values(doc.jobs).map((j) => j.concurrency)].filter(Boolean).map((c) => c.group);
      expect(groups).toEqual(agent.concurrency ? [agent.concurrency] : []);
      const inputs = Object.keys(doc.on.workflow_dispatch?.inputs || {});
      const declared = Object.keys(agent.trigger.schedule.inputs || {});
      if (agent.job) expect(inputs).toEqual(declared);
    });
  }
  it('nightly_crawl dispatch inputs', () => {
    const doc = YAML.parse(generated.find((g) => g.file === 'nightly-crawl.yml').text);
    expect(doc.on.workflow_dispatch.inputs.dry_run).toMatchObject({ type: 'boolean', default: false });
    expect(doc.jobs.review['timeout-minutes']).toBe(30);
  });
});

describe('optimizer (write-scoped scheduled session)', () => {
  const text = generated.find((g) => g.file === 'optimizer.yml').text;
  it('mints contents + pull_requests write; read-only agents stay read-only', () => {
    expect(text).toContain('"contents":"write"');
    expect(text).toContain('"pull_requests":"write"');
    const ro = generated.find((g) => g.file === 'security-researcher.yml').text;
    expect(ro).not.toContain('"contents":"write"');
    expect(ro).toContain('The token is read-only');
  });
  it('passes model/effort to claude and sets the git identity', () => {
    expect(text).toContain('--model "$MODEL"');
    expect(text).toContain('--effort "$EFFORT"');
    expect(text).toContain('git config --global user.name "the-intern-bot[bot]"');
    expect(text).toContain('git config --global user.email');
  });
  it('is tbgwaf-only, every 2 days', () => {
    expect(spec.agents.optimizer.trigger.schedule.projects).toEqual(['tbgwaf']);
    expect(spec.agents.optimizer.trigger.schedule.cron).toBe('15 3 */2 * *');
    expect(spec.agents.optimizer.model).toBe('claude-opus-5-5');
  });
});

describe('dispatchBlock', () => {
  it('empty', () => expect(gen.dispatchBlock(undefined)).toBe('workflow_dispatch: {}'));
  it('inputs', () => {
    const doc = YAML.parse(`on:\n  ${gen.dispatchBlock({ a: { description: 'say "hi"', type: 'boolean', default: true } })}\n`);
    expect(doc.on.workflow_dispatch.inputs.a).toEqual({ description: 'say "hi"', type: 'boolean', required: false, default: true });
  });
});

describe('failure modes', () => {
  const tmpl = (body) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmpl-'));
    fs.mkdirSync(path.join(dir, 'jobs'));
    fs.copyFileSync(path.join(ROOT, 'scripts/templates/scheduled-llm-session.yml'), path.join(dir, 'scheduled-llm-session.yml'));
    for (const j of require('../lib/agentic').JOBS) fs.writeFileSync(path.join(dir, 'jobs', `${j}.yml`), body);
    return dir;
  };
  const only = (name) => ({ ...spec, agents: { [name]: spec.agents[name] } });
  const ok = 'name: x\non:\n  schedule:\n    - cron: \'__CRON__\'\n  __WORKFLOW_DISPATCH__\npermissions:\n  contents: __PERMISSION_CONTENTS__\njobs: {}\n';

  it('unknown template variable fails', () => {
    expect(() => gen.generateAll(only('cleanup_data_branches'), tmpl(ok + '# __NOPE__\n'))).toThrow(/__NOPE__/);
  });
  it('variable unset for the agent fails (no concurrency)', () => {
    expect(() => gen.generateAll(only('cleanup_data_branches'), tmpl(ok + '# __CONCURRENCY__\n'))).toThrow(/__CONCURRENCY__/);
  });
  it('secret used but not declared fails', () => {
    expect(() => gen.generateAll(only('update_model_list'), tmpl(ok + '# ${{ secrets.EXTRA }}\n'))).toThrow(/secrets/);
  });
  it('permissions not matching the agent fail', () => {
    expect(() => gen.generateAll(only('cleanup_data_branches'), tmpl(ok.replace('__PERMISSION_CONTENTS__', 'write') + '# ${{ secrets.DATA_REPO_TOKEN }} ${{ secrets.APP_ID }} ${{ secrets.APP_PRIVATE_KEY }}\n'))).toThrow(/permissions/);
  });
  it('missing job template fails', () => {
    const dir = tmpl(ok);
    fs.rmSync(path.join(dir, 'jobs', 'nightly-crawl.yml'));
    expect(() => gen.generateAll(only('nightly_crawl'), dir)).toThrow(/no workflow template/);
  });
});

describe('--check drift detection', () => {
  const dirWith = (files) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-'));
    for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), t);
    return dir;
  };
  const real = Object.fromEntries(generated.map((g) => [g.file, g.text]));

  it('clean', () => expect(gen.findProblems(generated, dirWith(real))).toEqual([]));
  it('hand edit is stale', () => {
    const dir = dirWith({ ...real, 'nightly-crawl.yml': real['nightly-crawl.yml'] + '# edit\n' });
    expect(gen.findProblems(generated, dir)).toEqual(['stale: .github/workflows/nightly-crawl.yml']);
  });
  it('missing file', () => {
    const { 'nightly-crawl.yml': _, ...rest } = real;
    expect(gen.findProblems(generated, dirWith(rest))).toEqual(['missing: .github/workflows/nightly-crawl.yml']);
  });
  it('hand-written schedule workflow', () => {
    const dir = dirWith({ ...real, 'rogue.yml': "on:\n  schedule:\n    - cron: '0 0 * * *'\njobs: {}\n", 'ci.yaml': "on:\n  schedule:\n    - cron: '0 6 * * *'\njobs: {}\n" });
    expect(gen.findProblems(generated, dir)).toEqual(['schedule workflow is not generated from agentic.yaml: .github/workflows/rogue.yml']);
  });
  it('orphaned generated file', () => {
    const dir = dirWith({ ...real, 'old.yml': gen.MARKER + '\nname: old\n' });
    expect(gen.findProblems(generated, dir)).toEqual(['orphaned generated file (no schedule agent): .github/workflows/old.yml']);
  });
});

describe('schema: schedule inputs / id-token', () => {
  const base = fs.readFileSync(path.join(ROOT, 'agentic.yaml'), 'utf8');
  const errorsFor = (from, to) => {
    expect(base).toContain(from);
    return loadSpec(base.replace(from, to)).errors;
  };
  it('current file valid', () => expect(loadSpec(base).errors).toEqual([]));
  it('rejects bad input spec', () => {
    const e = errorsFor("            type: boolean\n            default: false", "            type: number\n            default: false");
    expect(e.join('\n')).toMatch(/inputs\.dry_run\.type/);
  });
  it('rejects id-token on a non-job agent', () => {
    const e = errorsFor("permissions: { contents: write, issues: write }\n    settings:\n      max_reviews", "permissions: { contents: write, issues: write, bogus: read }\n    settings:\n      max_reviews");
    expect(e.join('\n')).toMatch(/permissions\.bogus/);
  });
});
