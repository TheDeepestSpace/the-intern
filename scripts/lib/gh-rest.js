// Minimal GitHub REST helper for the review scripts. `fetchImpl` is injectable
// for tests. Throws on a non-2xx response (message carries the status and the
// first 300 chars of the body) unless `allow` lists the status.
async function gh(token, path, { method = 'GET', body, allow = [], fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'the-intern-bot',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok && !allow.includes(res.status)) {
    const err = new Error(`${method} ${path} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return null;
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) return { __status: res.status, ...(data || {}) };
  return data;
}

module.exports = { gh };
