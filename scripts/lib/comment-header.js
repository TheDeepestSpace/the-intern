// Shared helper: the harness prepends a small muted attribution header (plus
// a hidden marker) to every comment the-intern posts. Agents never write it.
const SAFE = /^[\w.\-:/\[\]]+$/;
const clean = (v) => { const s = String(v ?? '').trim(); return SAFE.test(s) ? s : ''; };

const MARKER_RE = /<!-- the-intern:[^>]*-->\s*/g;
const HEADER_RE = /^\s*<sub>[^\n]*<\/sub>\s*/;

// Strips a header/marker an agent may have written itself (idempotent).
function stripHeader(body) {
  return String(body ?? '').replace(MARKER_RE, '').replace(HEADER_RE, '');
}

function buildHeader({ backend, model } = {}) {
  const b = clean(backend).toLowerCase();
  const m = clean(model);
  if (!b && !m) return '<sub>the-intern</sub>\n<!-- the-intern -->\n\n';
  const label = [b, m].filter(Boolean).join(' · ');
  const attrs = [b && `backend=${b}`, m && `model=${m}`].filter(Boolean).join(' ');
  return `<sub>${label}</sub>\n<!-- the-intern: ${attrs} -->\n\n`;
}

function withHeader(body, meta) {
  return buildHeader(meta) + stripHeader(body).replace(/^\s+/, '');
}

module.exports = { buildHeader, withHeader, stripHeader };
