// Shared helper: the harness appends a small muted attribution footer (plus
// a hidden marker) to every comment the-intern posts. Agents never write it.
const SAFE = /^[\w.\-:/\[\]]+$/;
const clean = (v) => { const s = String(v ?? '').trim(); return SAFE.test(s) ? s : ''; };

const MARKER_RE = /<!-- the-intern(?::[^>]*)? -->[ \t]*\n?/g;
const SUB_RE = /<sub>[^\n]*<\/sub>/;
const HEAD_RE = /^\s*<sub>[^\n]*<\/sub>\s*/;
const FOOT_RE = /\s*<sub>[^\n]*<\/sub>\s*$/;

// Model each backend runs when no model= override is given. Single source of
// truth: the codex default is also what dispatcher.yml/specage.yml pass to
// `codex exec` (via build-model-flag.js's DEFAULT_CODEX_MODEL).
const DEFAULT_MODELS = { claude: 'claude-sonnet-5-5', codex: 'gpt-6.3-astra' };

function resolveModel(backend, model) {
  const m = clean(model);
  if (m && m !== 'default') return m;
  return DEFAULT_MODELS[clean(backend).toLowerCase()] || '';
}

// Strips a header/footer + marker an agent (or an older top-style header)
// wrote (idempotent; works from either end).
function stripHeader(body) {
  let s = String(body ?? '').replace(MARKER_RE, '');
  s = s.replace(HEAD_RE, '').replace(FOOT_RE, '');
  return s;
}

// Footer block, starting with a blank-line separator.
function buildHeader({ backend, model } = {}) {
  const b = clean(backend).toLowerCase();
  const m = resolveModel(b, model);
  if (!b && !m) return '\n\n<sub>the-intern</sub>\n<!-- the-intern -->\n';
  const label = [b, m].filter(Boolean).join(' · ');
  const attrs = [b && `backend=${b}`, m && `model=${m}`].filter(Boolean).join(' ');
  return `\n\n<sub>${label}</sub>\n<!-- the-intern: ${attrs} -->\n`;
}

function withHeader(body, meta) {
  return stripHeader(body).trim() + buildHeader(meta);
}

module.exports = { buildHeader, withHeader, stripHeader, resolveModel, DEFAULT_MODELS };
