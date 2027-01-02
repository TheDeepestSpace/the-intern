// The one way privileged (root) steps read a file the agent user could have
// written: anything under the target checkout, the agent's home or /tmp.
//
// Everything about such a file is untrusted, including its type. A plain
// fs.readFileSync follows a symlink to a root-only file (whose content then
// travels wherever the caller sends it), blocks forever on a FIFO and never
// returns from /dev/zero. So:
//
//   - open with O_NOFOLLOW (a symlink as the last component fails) and
//     O_NONBLOCK (a FIFO or device cannot hang the open or the read);
//   - fstat the descriptor that was actually opened and require a regular
//     file with a single link (a hard link is another name for a file that
//     lives elsewhere);
//   - require the opened descriptor to resolve to exactly the path asked
//     for, so no parent directory was a symlink either. On Linux this asks
//     the kernel where the descriptor points (/proc/self/fd), which holds
//     even if the path is swapped between the check and the open;
//   - read at most `maxBytes`, counted while reading, not from st_size.
//
// A missing file is reported as ENOENT so callers can keep treating "the
// agent wrote nothing" as the ordinary case; every other failure is an
// UnsafeAgentFileError and must not fall back to a plain read.
const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const OPEN_FLAGS = fs.constants.O_RDONLY
  | (fs.constants.O_NOFOLLOW || 0)
  | (fs.constants.O_NONBLOCK || 0)
  | (fs.constants.O_NOCTTY || 0);

class UnsafeAgentFileError extends Error {
  constructor(file, why) {
    super(`refusing to read ${file}: ${why}`);
    this.name = 'UnsafeAgentFileError';
    this.code = 'EUNSAFE_AGENT_FILE';
  }
}

function describeType(st) {
  if (st.isDirectory()) return 'a directory';
  if (st.isFIFO()) return 'a FIFO';
  if (st.isSocket()) return 'a socket';
  if (st.isCharacterDevice() || st.isBlockDevice()) return 'a device';
  if (st.isSymbolicLink()) return 'a symlink';
  return 'not a regular file';
}

// Where the kernel says `fd` points. Falls back to resolving the path again
// where /proc is unavailable (non-Linux development machines).
function resolvedPathOf(fd, resolved) {
  if (process.platform === 'linux') return fs.readlinkSync(`/proc/self/fd/${fd}`);
  return fs.realpathSync(resolved);
}

// Opens `file` for reading and returns { fd, size }. The caller closes fd.
function openAgentFile(file) {
  if (typeof file !== 'string' || !file) throw new UnsafeAgentFileError(String(file), 'no path given');
  const resolved = path.resolve(file);
  let fd;
  try {
    fd = fs.openSync(resolved, OPEN_FLAGS);
  } catch (err) {
    if (err.code === 'ENOENT') throw err;
    // ELOOP/EMLINK: last component is a symlink. ENXIO: a socket or a
    // device with no driver. ENOTDIR: a parent is not a directory.
    const why = err.code === 'ELOOP' || err.code === 'EMLINK' ? 'it is a symlink' : `cannot open (${err.code || err.message})`;
    throw new UnsafeAgentFileError(file, why);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new UnsafeAgentFileError(file, `it is ${describeType(st)}`);
    if (st.nlink !== 1) throw new UnsafeAgentFileError(file, `it has ${st.nlink} hard links`);
    let actual;
    try {
      actual = resolvedPathOf(fd, resolved);
    } catch (err) {
      throw new UnsafeAgentFileError(file, `cannot verify its location (${err.code || err.message})`);
    }
    if (actual !== resolved) throw new UnsafeAgentFileError(file, 'a parent directory is a symlink');
    return { fd, size: st.size };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function readFd(fd, file, maxBytes, position = 0) {
  const chunks = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const n = fs.readSync(fd, buf, 0, buf.length, position + total);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) throw new UnsafeAgentFileError(file, `it is larger than ${maxBytes} bytes`);
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total);
}

// Reads a whole agent-written file. `encoding: null` returns a Buffer.
function readAgentFile(file, { maxBytes = DEFAULT_MAX_BYTES, encoding = 'utf8' } = {}) {
  const { fd } = openAgentFile(file);
  try {
    const data = readFd(fd, file, maxBytes);
    return encoding ? data.toString(encoding) : data;
  } finally {
    fs.closeSync(fd);
  }
}

// Reads only the last `tailBytes` of an agent-written file (transcripts).
function readAgentFileTail(file, tailBytes, { encoding = 'utf8' } = {}) {
  const { fd, size } = openAgentFile(file);
  try {
    const start = Math.max(0, size - tailBytes);
    // The file may grow after fstat; cap what is read from `start` anyway.
    const buf = Buffer.allocUnsafe(Math.min(tailBytes, size - start));
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, start + got);
      if (n === 0) break;
      got += n;
    }
    const data = buf.subarray(0, got);
    return { truncated: start > 0, data: encoding ? data.toString(encoding) : data };
  } finally {
    fs.closeSync(fd);
  }
}

// Like readAgentFile, but a missing file is `null`. An unsafe file still throws.
function readAgentFileIfExists(file, options) {
  if (!file) return null;
  try {
    return readAgentFile(file, options);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// For "did the agent leave this marker" checks: true only for a real regular
// file at exactly this path. Never follows a symlink.
function isAgentRegularFile(file) {
  try {
    fs.closeSync(openAgentFile(file).fd);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  DEFAULT_MAX_BYTES,
  UnsafeAgentFileError,
  openAgentFile,
  readAgentFile,
  readAgentFileTail,
  readAgentFileIfExists,
  isAgentRegularFile,
};
