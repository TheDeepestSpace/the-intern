// Pure array-manipulation helpers over the pending-retries.json entry list.
// No git/filesystem I/O here (that lives in manage-pending-retries.js) so
// the retry-cap / dedup / due-time logic can be unit tested directly.

const DEFAULT_MAX_RETRIES = 3;

function findIndex(entries, key) {
  return entries.findIndex((e) => e.key === key);
}

// Called from the dispatcher/telegram-session failure path when a usage-limit
// stall is detected. Upserts by `key` (one entry per issue/PR or telegram
// chat) and never increments retryCount itself — only the poller does that,
// at the moment it actually re-fires a retry (see markFired below). If the
// existing entry already used up its retry budget, this is itself a retry
// that stalled again: report `exhausted` so the caller can alert the admin
// and stop, instead of silently re-queuing forever.
function upsertStall(entries, params, now = Date.now()) {
  const { key, maxRetries = DEFAULT_MAX_RETRIES } = params;
  const idx = findIndex(entries, key);
  const existing = idx === -1 ? null : entries[idx];

  if (existing && existing.retryCount >= maxRetries) {
    return {
      entries: entries.filter((e) => e.key !== key),
      entry: existing,
      isNew: false,
      exhausted: true,
    };
  }

  const nowIso = new Date(now).toISOString();
  const entry = {
    key,
    source: params.source,
    targetRepo: params.targetRepo || null,
    issueNumber: params.issueNumber || null,
    chatId: params.chatId || null,
    dispatch: params.dispatch,
    retryCount: existing ? existing.retryCount : 0,
    maxRetries,
    retryAfter: params.retryAfter,
    matchedText: params.matchedText || null,
    createdAt: existing ? existing.createdAt : nowIso,
    updatedAt: nowIso,
  };

  const nextEntries = existing
    ? entries.map((e) => (e.key === key ? entry : e))
    : [...entries, entry];

  return { entries: nextEntries, entry, isNew: !existing, exhausted: false };
}

// Called from the dispatcher/telegram-session success path. Removes the
// entry for `key` if present (meaning this run resumed from a queued
// retry) so the caller can send a "resumed" notification.
function resolveEntry(entries, key) {
  const idx = findIndex(entries, key);
  if (idx === -1) return { entries, removed: null };
  return { entries: entries.filter((e) => e.key !== key), removed: entries[idx] };
}

// Poller: entries whose retry_after has passed. No blind polling — only
// entries that are actually due come back.
function findDue(entries, now = Date.now()) {
  return entries.filter((e) => Date.parse(e.retryAfter) <= now);
}

// Poller: called right before re-firing a due entry's dispatch. Bumps
// retryCount and pushes retryAfter forward by `lockMs` as a lease so a
// second poller run within the same cycle can't double-fire the same entry
// while the re-fired job is still running.
function markFired(entries, key, { lockMs, now = Date.now() }) {
  const idx = findIndex(entries, key);
  if (idx === -1) return { entries, entry: null };
  const entry = {
    ...entries[idx],
    retryCount: entries[idx].retryCount + 1,
    retryAfter: new Date(now + lockMs).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  return { entries: entries.map((e) => (e.key === key ? entry : e)), entry };
}

// Poller defense-in-depth: an entry that is due but already at its retry cap
// (shouldn't normally happen, since upsertStall/markFired keep count <=
// maxRetries before ever re-queuing, but a run that fires without ever
// reaching the failure/success path — e.g. a killed runner — could leave
// one behind). Remove it and let the caller alert the admin.
function removeExhausted(entries, key) {
  const idx = findIndex(entries, key);
  if (idx === -1) return { entries, entry: null };
  return { entries: entries.filter((e) => e.key !== key), entry: entries[idx] };
}

// ---------------------------------------------------------------- re-fire
// What the poller may re-fire. pending-retries.json is stored data: the
// poller never replays an entry's `dispatch` as found. It rebuilds the
// request from this allowlist instead, so a stored entry cannot choose
// another workflow, another ref, or extra inputs.
const RETRY_WORKFLOWS = {
  'dispatcher.yml': ['agent', 'parameters', 'target_repo', 'pr_number', 'comment_body', 'installation_id', 'dispatch'],
};
const RETRY_EVENT_TYPES = new Set([
  'issue_comment', 'pull_request_review', 'pull_request_review_comment',
  'ci_failure', 'coderabbit_review', 'merge_conflict', // dispatcher.yml
  'telegram_message', // telegram-session.yml
  'agent_commit', // specage.yml
]);
const MAX_INPUTS_CHARS = 65535; // GitHub's own workflow_dispatch limit
const MAX_CLIENT_PAYLOAD_CHARS = 65535;

class InvalidDispatchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidDispatchError';
    this.invalidDispatch = true;
  }
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// Returns a new dispatch object built only from allowlisted parts of
// `entry.dispatch`; throws InvalidDispatchError for anything else. `ref` is
// the branch every workflow_dispatch re-fire runs on (the stored ref is
// ignored).
function rebuildDispatch(entry, { ref = 'main' } = {}) {
  const stored = entry && entry.dispatch;
  if (!isPlainObject(stored)) throw new InvalidDispatchError('Unknown dispatch type: (none)');

  if (stored.type === 'workflow_dispatch') {
    const allowedInputs = Object.prototype.hasOwnProperty.call(RETRY_WORKFLOWS, stored.workflow) ? RETRY_WORKFLOWS[stored.workflow] : null;
    if (!allowedInputs) throw new InvalidDispatchError(`Rejected dispatch: workflow "${String(stored.workflow).slice(0, 80)}" is not re-fireable`);
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(ref)) throw new InvalidDispatchError('Rejected dispatch: invalid re-fire ref');
    if (stored.inputs !== undefined && !isPlainObject(stored.inputs)) throw new InvalidDispatchError('Rejected dispatch: inputs must be an object');
    const inputs = {};
    for (const name of allowedInputs) {
      const value = (stored.inputs || {})[name];
      if (value === undefined || value === null) continue;
      if (!['string', 'number', 'boolean'].includes(typeof value)) throw new InvalidDispatchError(`Rejected dispatch: input "${name}" is not a scalar`);
      inputs[name] = String(value);
    }
    if (JSON.stringify(inputs).length > MAX_INPUTS_CHARS) throw new InvalidDispatchError('Rejected dispatch: inputs are too large');
    return { type: 'workflow_dispatch', workflow: stored.workflow, ref, inputs };
  }

  if (stored.type === 'repository_dispatch') {
    if (typeof stored.eventType !== 'string' || !RETRY_EVENT_TYPES.has(stored.eventType)) {
      throw new InvalidDispatchError(`Rejected dispatch: event type "${String(stored.eventType).slice(0, 80)}" is not re-fireable`);
    }
    const clientPayload = stored.clientPayload === undefined ? {} : stored.clientPayload;
    if (!isPlainObject(clientPayload)) throw new InvalidDispatchError('Rejected dispatch: client payload must be an object');
    // Round-trip through JSON: only plain data survives, as a fresh object.
    const serialized = JSON.stringify(clientPayload);
    if (serialized.length > MAX_CLIENT_PAYLOAD_CHARS) throw new InvalidDispatchError('Rejected dispatch: client payload is too large');
    const rebuilt = JSON.parse(serialized);
    // A Telegram retry is keyed by chat: it may only go back to that chat.
    const isTelegram = stored.eventType === 'telegram_message';
    const telegramKeyed = entry.source === 'telegram' || /^telegram:/.test(String(entry.key || ''));
    if (isTelegram !== telegramKeyed) throw new InvalidDispatchError('Rejected dispatch: event type does not match the entry source');
    if (isTelegram) {
      const chat = String(rebuilt.chat_id ?? '');
      if (!chat || `telegram:${chat}` !== entry.key || (entry.chatId && String(entry.chatId) !== chat)) {
        throw new InvalidDispatchError('Rejected dispatch: chat does not match the entry key');
      }
    }
    return { type: 'repository_dispatch', eventType: stored.eventType, clientPayload: rebuilt };
  }

  throw new InvalidDispatchError(`Unknown dispatch type: ${String(stored.type).slice(0, 80)}`);
}

module.exports = {
  DEFAULT_MAX_RETRIES,
  RETRY_WORKFLOWS,
  RETRY_EVENT_TYPES,
  InvalidDispatchError,
  rebuildDispatch,
  upsertStall,
  resolveEntry,
  findDue,
  markFired,
  removeExhausted,
};
