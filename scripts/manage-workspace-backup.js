// Backs up uncommitted/unpushed work left in the target-repo checkout when a
// dispatcher run ends without cleanly finishing (crash, timeout, killed
// runner, silent stall — issue #115), and restores it at the start of the
// next run for the same target repo/issue. Same git-branch-as-datastore
// pattern manage-summaries.js and manage-pending-retries.js use for
// the-intern-data, this time on a per-key orphan branch
// `workspace/<repo-slug>/<issue#>`.
//
// Two things can be left behind, and both are covered:
//   - uncommitted changes in the working tree (staged or not)
//   - local commits that were never pushed (agent committed, then the run
//     died before `git push` — a clean working tree alone does not mean
//     there is nothing to lose)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync, execFileSync } = require('child_process');
const { resolveDataRepoRemoteUrl, redactUrl } = require('./data-repo-remote.js');
const { readAgentFileIfExists, readAgentFileTail, isAgentRegularFile } = require('./lib/agent-file.js');

const DIFF_FILE = 'diff.patch';
const COMMITS_FILE = 'commits.patch';
const FILE_LISTING_FILE = 'file-listing.txt';
const TRANSCRIPT_DIR = 'transcript';
const LARGE_BUFFER = 1024 * 1024 * 50;
// GitHub hard-rejects any pushed file over 100MB (GH001) — the exact
// rejection that paged the maintainer in issue #167, for a session whose
// real diff was <60 lines. A commits.patch anywhere near that size is a
// signal that resolveAheadBase() picked an implausible base (e.g. `@{u}`
// pointing somewhere unrelated, or a stale baseline sha) rather than real
// unpushed work, so it's treated as a skip-and-warn instead of a value to
// push and let fail downstream.
const MAX_COMMITS_PATCH_BYTES = 1024 * 1024 * 90;
// Agent-infra bookkeeping that must never enter the backup: it's written into
// the target checkout by the dispatcher's "Run agent" step, not by the agent,
// and restoring it on the next dispatch would dump it back as an uncommitted
// change for the agent to (wrongly) review and commit.
const EXCLUDED_PATHS = ['session_result.txt'];
// Per-file ceiling for the working-tree/ahead-commit backup. Large binaries
// (e.g. golden screenshots) are skipped — listed in file-listing.txt with
// their size — so one huge file can't sink the backup of everything else
// (issue #369). Overridable via WORKSPACE_BACKUP_MAX_FILE_BYTES.
const MAX_FILE_BYTES = 5 * 1024 * 1024;
// Unpushed commits are also preserved as a real branch ref on the-intern-data
// so they survive even when commits.patch had to be skipped.
const COMMITS_BRANCH_PREFIX = 'workspace-commits';
// Debugging aid only (see collectTranscriptFiles below) — capped so a crash
// mid-session doesn't push an unbounded, possibly secret-containing
// transcript into the-intern-data. The tail is what matters for debugging a
// stall anyway.
const TRANSCRIPT_MAX_LINES = 500;
// The target-repo checkout (this module's cwd/worktree source in production)
// has its own installation token persisted as a global-matching
// `http.https://github.com/.extraheader` (dispatcher.yml's "Checkout target
// repository" step can't set persist-credentials: false — the agent's own
// push back to the target repo relies on it, see issue #128). That header
// wins over the DATA_REPO_TOKEN embedded in remoteUrl's basic-auth userinfo,
// so every fetch/push aimed at the-intern-data must explicitly clear it for
// just that command.
const CLEAR_TARGET_REPO_EXTRAHEADER = '-c http.https://github.com/.extraheader=';

function sanitizeSlug(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, '-');
}

function getBranchName(targetRepo, issueNumber) {
  return `workspace/${sanitizeSlug(targetRepo)}/${sanitizeSlug(issueNumber)}`;
}

// Mirrors manage-pending-retries.js's runGit: stdio is suppressed on an
// allowed failure so an expected miss (e.g. probing a branch that may not
// exist yet) doesn't print a raw `fatal: ...` line into the job log.
//
// trim defaults to true (fine for branch names/shas/single-line output), but
// must be turned off for anything that becomes patch content: a trailing
// newline in a diff/format-patch hunk is meaningful to `git apply`/`git am` —
// stripping it silently corrupts the last line of the last hunk.
function runGit(cmd, options = {}) {
  const { allowFailure = false, stdio: callerStdio, trim = true, ...execOptions } = options;
  try {
    const stdio = allowFailure ? ['pipe', 'pipe', 'pipe'] : callerStdio;
    const output = execSync(`git ${cmd}`, { encoding: 'utf8', maxBuffer: LARGE_BUFFER, ...execOptions, stdio });
    return trim ? output.trim() : output;
  } catch (err) {
    if (allowFailure) return '';
    const detail = (err.stderr || err.message || '').toString().trim();
    throw new Error(`git ${redactUrl(cmd)} failed: ${redactUrl(detail)}`);
  }
}

// Same as runGit, but for commands whose stdout can be large/binary (diff,
// format-patch). execSync's default stdio pipes stdout through Node, which
// reads it synchronously in a tight loop; on Linux, a child that produces
// output faster than that loop drains the pipe can overflow it and crash
// with ENOBUFS — an OS pipe-capacity error, not the maxBuffer Node-side
// limit, so raising maxBuffer does not help (issue #149). Redirecting stdout
// straight to a file descriptor sidesteps Node's pipe entirely; the OS
// writes the file directly and there is no synchronous reader to overrun.
function runGitToFile(cmd, options = {}) {
  const { allowFailure = false, trim = true, ...execOptions } = options;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-backup-git-'));
  const outFile = path.join(tmpDir, 'output');
  const fd = fs.openSync(outFile, 'w');
  try {
    execSync(`git ${cmd}`, { maxBuffer: LARGE_BUFFER, ...execOptions, stdio: ['ignore', fd, 'pipe'] });
    const output = fs.readFileSync(outFile, 'utf8');
    return trim ? output.trim() : output;
  } catch (err) {
    if (allowFailure) return '';
    const detail = (err.stderr || err.message || '').toString().trim();
    throw new Error(`git ${redactUrl(cmd)} failed: ${redactUrl(detail)}`);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// Same as runGitToFile, but for callers that need to enforce a size ceiling
// without paying for it: an implausible ahead-base can turn format-patch's
// output into a multi-hundred-MB patch, and reading that whole thing into a
// string just to immediately discover it's over the limit and throw it away
// defeats the point of the sanity check. Stats the file on disk first and,
// when it's over maxBytes, returns only the size — the caller never pays for
// fs.readFileSync on the oversized patch.
function runGitToFileSized(cmd, maxBytes, options = {}) {
  const { allowFailure = false, trim = true, ...execOptions } = options;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-backup-git-'));
  const outFile = path.join(tmpDir, 'output');
  const fd = fs.openSync(outFile, 'w');
  try {
    execSync(`git ${cmd}`, { maxBuffer: LARGE_BUFFER, ...execOptions, stdio: ['ignore', fd, 'pipe'] });
    const { size } = fs.statSync(outFile);
    if (size > maxBytes) return { tooLarge: true, size, content: '' };
    const output = fs.readFileSync(outFile, 'utf8');
    return { tooLarge: false, size, content: trim ? output.trim() : output };
  } catch (err) {
    if (allowFailure) return { tooLarge: false, size: 0, content: '' };
    const detail = (err.stderr || err.message || '').toString().trim();
    throw new Error(`git ${redactUrl(cmd)} failed: ${redactUrl(detail)}`);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function getCommitsBranchName(targetRepo, issueNumber) {
  return `${COMMITS_BRANCH_PREFIX}/${sanitizeSlug(targetRepo)}/${sanitizeSlug(issueNumber)}`;
}

// argv-based (no shell) git, for commands taking file names from the tree.
function gitArgsToFile(args, { trim = false } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-backup-git-'));
  const outFile = path.join(tmpDir, 'output');
  const fd = fs.openSync(outFile, 'w');
  try {
    execFileSync('git', args, { stdio: ['ignore', fd, 'pipe'], maxBuffer: LARGE_BUFFER });
    const out = fs.readFileSync(outFile, 'utf8');
    return trim ? out.trim() : out;
  } catch (err) {
    const detail = (err.stderr || err.message || '').toString().trim();
    throw new Error(`git ${args.join(' ')} failed: ${redactUrl(detail)}`);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// Modified/untracked/staged working-tree files over maxFileBytes.
function findLargeWorkingTreeFiles(maxFileBytes) {
  const out = gitArgsToFile(['ls-files', '-m', '-o', '--exclude-standard', '-z']);
  const staged = gitArgsToFile(['diff', '--cached', '--name-only', '-z', '--diff-filter=d', 'HEAD']);
  const large = [];
  // `diff --binary` embeds the old blob too (reverse hunk), so a large tracked
  // file that was deleted or shrunk must be skipped on its HEAD size as well.
  const seen = new Set();
  for (const { file, size } of rawBlobSizes(['diff', 'HEAD', '--raw', '--no-abbrev', '--no-renames', '-z'], maxFileBytes)) {
    seen.add(file);
    large.push({ file, size });
  }
  for (const file of new Set([...out.split('\0'), ...staged.split('\0')].filter(Boolean))) {
    if (seen.has(file)) continue;
    try {
      // lstat: a symlink is stored as its link text, not its destination.
      const { size } = fs.lstatSync(file);
      if (size > maxFileBytes) large.push({ file, size });
    } catch {
      // Deleted file — nothing to size, still backed up as a deletion.
    }
  }
  return large;
}

// Parses `--raw -z` output and returns files where either the old or new blob
// is over maxFileBytes. Binary patches embed both sides (and format-patch every
// intermediate blob), so deletions and shrinking edits of big files count too.
function rawBlobSizes(args, maxFileBytes) {
  const out = gitArgsToFile(args);
  const tokens = out.split('\0').filter(t => t !== '' && t !== '\n');
  const worst = new Map();
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i].replace(/^\n+/, '').split(' ');
    const file = tokens[i + 1];
    for (const sha of [meta[2], meta[3]]) {
      if (!sha || /^0+$/.test(sha)) continue;
      const size = Number(gitBlobSize(sha));
      if (size > maxFileBytes && size > (worst.get(file) || 0)) worst.set(file, size);
    }
  }
  return [...worst].map(([file, size]) => ({ file, size }));
}

// Files touched by any commit in base..HEAD whose blob (old or new side), in
// any of those commits, is over maxFileBytes.
function findLargeAheadFiles(base, maxFileBytes) {
  return rawBlobSizes(['log', '--format=', '--raw', '--no-abbrev', '--no-renames', '-z', `${base}..HEAD`], maxFileBytes);
}

function ensureSafeDirectory(dir = process.cwd()) {
  runGit(`config --global --add safe.directory "${dir}"`, { allowFailure: true });
}

function writeOutput(name, value) {
  if (!process.env.GITHUB_OUTPUT) return;
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

async function resolveRemoteUrl() {
  const remoteUrl = await resolveDataRepoRemoteUrl();
  if (!remoteUrl) {
    throw new Error('the-intern-data remote is not configured (DATA_REPO_TOKEN or DATA_REPO_REMOTE_URL)');
  }
  return remoteUrl;
}

// Local commits are only recoverable if we know what to diff against. Prefer
// the branch's real upstream (accounts for anything the agent fetched/pulled
// mid-run); fall back to the HEAD sha captured before the agent started
// (dispatcher.yml writes this to /tmp/stop_hook_baseline_sha.txt already, for
// the stop hook) so a brand-new local branch that was never pushed is still
// covered.
function resolveAheadBase(baselineShaFile) {
  // Resolve to the immutable commit sha, not the symbolic `origin/main`-style
  // ref: rev-list and format-patch below are two separate git invocations,
  // and a concurrent fetch updating the remote-tracking ref between them
  // could otherwise make the reported commit count and the patch content
  // disagree about what "ahead" means.
  const upstream = runGit('rev-parse --verify @{u}', { allowFailure: true });
  if (upstream) return upstream;
  // The baseline file is written by the agent's own run script, so both its
  // type and its content are untrusted: read it as a plain file only, and
  // accept nothing but a full object id before it goes anywhere near git.
  let sha = '';
  try {
    sha = (readAgentFileIfExists(baselineShaFile, { maxBytes: 1024 }) || '').trim();
  } catch (err) {
    console.warn(`::warning::Ignoring baseline sha file: ${err.message}`);
  }
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) return '';
  let type = '';
  try {
    type = execFileSync('git', ['cat-file', '-t', sha], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch { /* unknown object */ }
  return type === 'commit' ? sha : '';
}

// Filenames in logAheadCommitFiles below come from the commit history itself
// (an attacker who can get a commit merged controls them), so they can't be
// interpolated into a runGit() shell string the way `cat-file -s "sha:file"`
// used to — double quotes don't stop `$(...)` command substitution. Passing
// argv straight to execFileSync bypasses the shell entirely, so no quoting
// can matter regardless of what the filename contains.
function gitBlobSize(rev) {
  try {
    return execFileSync('git', ['cat-file', '-s', rev], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

// Bounds the per-file debug listings below so an implausible ahead-base
// (potentially thousands of unrelated commits/files, exactly the failure
// mode being diagnosed) can't turn a cheap logging aid into an unbounded
// file-listing.txt or a slow `git cat-file`-per-file loop.
const MAX_LISTED_FILES = 200;

// Debugging aid for diagnosing an implausible ahead-base (issue #167):
// returns which file(s) each ahead commit touches, with the file's blob size
// at that commit — never the file contents themselves. The point is to see
// *what* is inflating commits.patch without pushing (or even reading into
// memory) the bytes that did it. Returned as lines rather than logged
// directly so the caller can route them into file-listing.txt on the
// backup branch (the-intern-data) instead of the job log.
function logAheadCommitFiles(base) {
  const shas = runGit(`rev-list --reverse ${base}..HEAD`, { allowFailure: true });
  if (!shas) return [];

  const lines = [];
  let listed = 0;
  for (const sha of shas.split('\n')) {
    if (listed >= MAX_LISTED_FILES) break;
    const files = runGit(`show --pretty=format: --name-only ${sha}`, { allowFailure: true });
    for (const file of files ? files.split('\n').filter(Boolean) : []) {
      if (listed >= MAX_LISTED_FILES) break;
      const size = gitBlobSize(`${sha}:${file}`);
      lines.push(`${sha.slice(0, 7)} ${file} (${size || 'unknown'} bytes)`);
      listed++;
    }
  }
  if (listed >= MAX_LISTED_FILES) {
    lines.push(`... truncated after ${MAX_LISTED_FILES} files`);
  }
  return lines;
}

// Same debugging aid as logAheadCommitFiles, for the other source of backup
// content: files `git add -A` is about to stage that aren't tracked yet.
// Must run before that `git add -A` — `ls-files --others` stops seeing a
// file the moment it's staged.
function logUntrackedFiles() {
  const untracked = runGit('ls-files --others --exclude-standard', { allowFailure: true });
  if (!untracked) return [];

  const lines = [];
  let listed = 0;
  for (const file of untracked.split('\n')) {
    if (listed >= MAX_LISTED_FILES) break;
    let size = 'unknown';
    try {
      // lstat: an untracked symlink reports its own size, not its target's.
      size = fs.lstatSync(file).size;
    } catch {
      // Deleted/renamed between ls-files and stat — fine, best-effort only.
    }
    lines.push(`[untracked] ${file} (${size} bytes)`);
    listed++;
  }
  if (listed >= MAX_LISTED_FILES) {
    lines.push(`... truncated after ${MAX_LISTED_FILES} files`);
  }
  return lines;
}

// Runs against whatever git repo is cwd (the target-repo checkout in
// production). Stages everything so the diff below also picks up untracked
// files, same as the design in issue #115. Neither git call here is allowed
// to fail silently: `git diff`/`git format-patch` without --exit-code exit 0
// even when there's nothing to show, so a real failure (e.g. ENOBUFS on a
// huge diff) is a genuine error, not "nothing to back up" — swallowing it
// would make the caller believe the tree is clean and delete any existing
// backup instead of preserving it.
function collectWorkspaceState({
  baselineShaFile,
  maxCommitsPatchBytes = MAX_COMMITS_PATCH_BYTES,
  maxFileBytes = Number(process.env.WORKSPACE_BACKUP_MAX_FILE_BYTES) || MAX_FILE_BYTES,
} = {}) {
  const listingLines = [];
  const untrackedLines = logUntrackedFiles();
  if (untrackedLines.length > 0) {
    listingLines.push('untracked files:', ...untrackedLines);
  }

  const skipped = findLargeWorkingTreeFiles(maxFileBytes);
  const excludes = [...EXCLUDED_PATHS, ...skipped.map(f => f.file)].map(p => `:(exclude,literal)${p}`);
  for (const { file, size } of skipped) {
    console.warn(`::warning::workspace-backup: skipping large file ${file} (${size} bytes > ${maxFileBytes})`);
  }
  if (skipped.length > 0) {
    if (listingLines.length > 0) listingLines.push('');
    listingLines.push(`skipped large working-tree files (> ${maxFileBytes} bytes, NOT backed up):`,
      ...skipped.map(f => `${f.file} (${f.size} bytes)`));
  }

  if (skipped.length > 0) {
    // Exclusion pathspecs don't remove content already staged by the agent.
    execFileSync('git', ['reset', '-q', 'HEAD', '--', ...skipped.map(f => `:(literal)${f.file}`)], { stdio: ['ignore', 'pipe', 'pipe'] });
  }
  execFileSync('git', ['add', '-A', '--', '.', ...excludes], { stdio: ['ignore', 'pipe', 'pipe'] });
  const diffPatch = gitArgsToFile(['diff', '--cached', 'HEAD', '--binary']);
  let hasAheadCommits = false;

  const base = resolveAheadBase(baselineShaFile);
  let commitsPatch = '';
  if (base) {
    const commitCount = runGit(`rev-list --count ${base}..HEAD`, { allowFailure: true }) || '(unknown)';
    console.log(`workspace-backup: ahead-base=${base} commits-ahead=${commitCount}`);
    hasAheadCommits = Number(commitCount) > 0;
    const aheadFileLines = logAheadCommitFiles(base);
    const largeAhead = findLargeAheadFiles(base, maxFileBytes);
    for (const { file, size } of largeAhead) {
      console.warn(`::warning::workspace-backup: large file ${file} (${size} bytes) left out of commits.patch`);
    }
    if (largeAhead.length > 0) {
      listingLines.push('', `large files left out of commits.patch (> ${maxFileBytes} bytes; still on the ${COMMITS_BRANCH_PREFIX} branch):`,
        ...largeAhead.map(f => `${f.file} (${f.size} bytes)`));
    }
    if (aheadFileLines.length > 0) {
      if (listingLines.length > 0) listingLines.push('');
      listingLines.push(`ahead commits (base=${base}, commits-ahead=${commitCount}):`, ...aheadFileLines);
    }

    const patchExcludes = [...EXCLUDED_PATHS, ...largeAhead.map(f => f.file)]
      .map(p => `":(exclude,literal)${p.replace(/(["\\$`])/g, '\\$1')}"`).join(' ');
    const { tooLarge, size, content } = runGitToFileSized(
      `format-patch ${base}..HEAD --binary --stdout -- . ${patchExcludes}`,
      maxCommitsPatchBytes,
      { trim: false }
    );
    if (tooLarge) {
      console.warn(
        `::warning::workspace-backup: commits.patch would be ${(size / (1024 * 1024)).toFixed(1)}MB ` +
        `(base=${base}, commits-ahead=${commitCount}), over the ${(maxCommitsPatchBytes / (1024 * 1024)).toFixed(0)}MB ` +
        `sanity threshold. This almost always means the ahead-base is wrong, not that there is really this much ` +
        `unpushed work. Skipping the commits backup instead of pushing a patch that GitHub would reject. See ` +
        `file-listing.txt on the backup branch for per-file detail.`
      );
    } else {
      commitsPatch = content;
    }
  }

  return { diffPatch, commitsPatch, fileListing: listingLines.join('\n'), hasAheadCommits };
}

// Best-effort: picks up the newest Claude session transcript (if any) plus
// codex's own event log (if any). Debugging aid only — restore never reads
// these back, so a miss here must never fail the backup.
function collectTranscriptFiles({ homeDir = `/home/${process.env.AGENT_USER || 'dev'}`, codexEventsFile = '/tmp/codex-events.jsonl' } = {}) {
  const files = [];

  const projectsDir = path.join(homeDir, '.claude', 'projects');
  let newestClaude = null;
  try {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          const mtime = fs.lstatSync(full).mtimeMs;
          if (!newestClaude || mtime > newestClaude.mtime) newestClaude = { path: full, mtime };
        }
      }
    };
    walk(projectsDir);
  } catch {
    // No Claude session directory (codex backend, or nothing ever ran) — fine.
  }
  if (newestClaude) files.push({ name: 'claude-session.jsonl', path: newestClaude.path });

  if (codexEventsFile && isAgentRegularFile(codexEventsFile)) {
    files.push({ name: 'codex-events.jsonl', path: codexEventsFile });
  }

  return files;
}

// Copies only the last TRANSCRIPT_MAX_LINES lines of a transcript file rather
// than the whole thing — see TRANSCRIPT_MAX_LINES above. Reads only a bounded
// tail of the file itself first: a stalled session is exactly the case that
// produces a huge transcript, and reading the whole thing into a string risks
// high memory use or ERR_STRING_TOO_LONG just to throw most of it away.
const TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024;

function copyTranscriptTruncated(srcPath, destPath, maxLines = TRANSCRIPT_MAX_LINES) {
  // Transcripts are agent-written and this runs as root: plain regular
  // files only (lib/agent-file.js), never a symlink, FIFO or device.
  const { truncated, data } = readAgentFileTail(srcPath, TRANSCRIPT_TAIL_BYTES);
  const lines = data.split('\n');
  if (truncated) lines.shift();
  const tail = lines.length > maxLines ? lines.slice(-maxLines) : lines;
  fs.writeFileSync(destPath, tail.join('\n'));
}

// Fetches the backup branch, runs `prepare()` to build its new content, and
// pushes with retry on non-fast-forward — the same race
// manage-summaries.js/manage-pending-retries.js guard against: another run
// can push to this backup branch between our fetch and our push. Always
// fetches first (even on attempt 1), so a push against an already-existing
// remote branch doesn't waste a guaranteed-to-be-rejected round trip.
function pushWithRetry(remoteUrl, branchName, gitOpts, prepare, { maxAttempts = 3 } = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    runGit('checkout --detach', { ...gitOpts, allowFailure: true });
    runGit(`branch -D ${branchName}`, { ...gitOpts, allowFailure: true });
    runGit(`${CLEAR_TARGET_REPO_EXTRAHEADER} fetch ${remoteUrl} ${branchName}:${branchName}`, { ...gitOpts, allowFailure: true });

    prepare();

    try {
      runGit(`${CLEAR_TARGET_REPO_EXTRAHEADER} push ${remoteUrl} ${branchName}`, gitOpts);
      return;
    } catch (err) {
      const isRejected = /non-fast-forward|fetch first/i.test(err.message);
      if (isRejected && attempt < maxAttempts) {
        console.warn(`Push to ${branchName} was rejected (attempt ${attempt}/${maxAttempts}), retrying: ${err.message}`);
        continue;
      }
      throw err;
    }
  }
}

// Pushes an empty tree to the backup branch (or does nothing if it's already
// empty/absent), so a later run never re-applies stale content. Uses a
// detached worktree rather than checking out the orphan branch in cwd —
// cwd is the target-repo checkout, which the caller (or a later workflow
// step) still needs intact.
async function clearBackup(targetRepo, issueNumber) {
  if (!targetRepo || !issueNumber) return;
  ensureSafeDirectory();

  let remoteUrl;
  try {
    remoteUrl = await resolveRemoteUrl();
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
    return;
  }

  const branchName = getBranchName(targetRepo, issueNumber);
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-backup-clear-'));
  const gitOpts = { cwd: worktreeDir };
  try {
    runGit(`worktree add --detach "${worktreeDir}"`);
    ensureSafeDirectory(worktreeDir);
    runGit('config user.name "the-intern-bot[bot]"', { ...gitOpts, allowFailure: true });
    runGit('config user.email "308992161+the-intern-bot[bot]@users.noreply.github.com"', { ...gitOpts, allowFailure: true });

    try {
      runGit(`${CLEAR_TARGET_REPO_EXTRAHEADER} fetch ${remoteUrl} ${branchName}:${branchName}`, gitOpts);
    } catch (err) {
      if (/couldn't find remote ref/i.test(err.message)) {
        console.log(`No backup branch ${branchName} to clear.`);
        return;
      }
      throw err;
    }
    runGit(`checkout ${branchName}`, gitOpts);

    const tracked = runGit('ls-files', { ...gitOpts, allowFailure: true });
    if (!tracked) {
      console.log(`Backup branch ${branchName} is already empty.`);
      return;
    }

    pushWithRetry(remoteUrl, branchName, gitOpts, () => {
      runGit(`checkout ${branchName}`, gitOpts);
      runGit('rm -rf --ignore-unmatch .', gitOpts);
      runGit(`commit --allow-empty -m "workspace-backup: cleared ${new Date().toISOString()}"`, gitOpts);
    });
    console.log(`Cleared backup branch ${branchName}.`);
  } catch (err) {
    console.error(`::error::Failed to clear backup branch ${branchName}: ${err.message}`);
    process.exitCode = 1;
  } finally {
    // Deletes only the local ref inside the worktree's shared object store
    // (the target-repo checkout in production) — the backup branch itself
    // lives on the-intern-data's remote and is untouched. A linked worktree
    // shares refs with the repo it was created from, so leaving this ref
    // around would make the backup content (including transcripts) fetchable
    // from within the target checkout, and thus pushable by a subsequent
    // `git push --all`/`--mirror`.
    runGit(`branch -D ${branchName}`, { ...gitOpts, allowFailure: true });
    runGit(`worktree remove --force "${worktreeDir}"`, { allowFailure: true });
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
}

// Best-effort: also pushes the unpushed local commits themselves as a branch
// on the-intern-data, so they survive even if commits.patch was skipped
// (too large / wrong base). Runs from cwd (the target checkout) since that's
// where the commits live. Never fails the backup. Never force-pushes: a
// previous recovery ref may hold the only copy of earlier work, so if HEAD
// isn't a fast-forward of it, HEAD goes to a new sha-suffixed ref instead.
// Returns the ref that now holds HEAD, or '' on failure.
function pushAheadCommits(remoteUrl, targetRepo, issueNumber) {
  const ref = getCommitsBranchName(targetRepo, issueNumber);
  const attempts = [ref, `${ref}-${runGit('rev-parse --short=12 HEAD', { allowFailure: true }) || Date.now()}`];
  for (const candidate of attempts) {
    try {
      runGit(`${CLEAR_TARGET_REPO_EXTRAHEADER} push ${remoteUrl} HEAD:refs/heads/${candidate}`);
      console.log(`Pushed unpushed commits to the-intern-data:${candidate}`);
      return candidate;
    } catch (err) {
      const rejected = /non-fast-forward|fetch first|rejected/i.test(err.message);
      if (!rejected || candidate === attempts[attempts.length - 1]) {
        console.warn(`::warning::Could not push unpushed commits to ${candidate}: ${err.message}`);
        return '';
      }
      console.warn(`::warning::${candidate} has diverging history; keeping it and using a new ref.`);
    }
  }
  return '';
}

// Pushes the collected diff/commits/transcript to the backup branch. Retries
// on non-fast-forward like manage-summaries.js/manage-pending-retries.js —
// a stray leftover branch from an ancient run and this run's write can race.
async function saveBackup(targetRepo, issueNumber, { diffPatch: collectedDiffPatch, commitsPatch: collectedCommitsPatch, transcriptFiles = [], fileListing: collectedFileListing = '', hasAheadCommits = false }) {
  if (!targetRepo || !issueNumber) return;
  if (!collectedDiffPatch && !collectedCommitsPatch && !collectedFileListing) {
    console.log('Nothing uncommitted or unpushed to back up; clearing any stale backup instead.');
    await clearBackup(targetRepo, issueNumber);
    return;
  }

  ensureSafeDirectory();
  let remoteUrl;
  try {
    remoteUrl = await resolveRemoteUrl();
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
    return;
  }

  // Independent of the patch-branch save below, and done first so the
  // listing's "still on the commits branch" claim is true when it is stored.
  let fileListing = collectedFileListing;
  if (hasAheadCommits) {
    const pushedRef = pushAheadCommits(remoteUrl, targetRepo, issueNumber);
    fileListing = pushedRef
      ? fileListing.replace(`still on the ${COMMITS_BRANCH_PREFIX} branch`, `still on the ${pushedRef} branch`)
      : fileListing.replace(`still on the ${COMMITS_BRANCH_PREFIX} branch`, `${COMMITS_BRANCH_PREFIX} branch push failed, not preserved`);
  }

  const branchName = getBranchName(targetRepo, issueNumber);
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-backup-save-'));
  const gitOpts = { cwd: worktreeDir };

  try {
    runGit(`worktree add --detach "${worktreeDir}"`);
    ensureSafeDirectory(worktreeDir);
    runGit('config user.name "the-intern-bot[bot]"', { ...gitOpts, allowFailure: true });
    runGit('config user.email "308992161+the-intern-bot[bot]@users.noreply.github.com"', { ...gitOpts, allowFailure: true });

    pushWithRetry(remoteUrl, branchName, gitOpts, () => {
      try {
        runGit(`checkout --orphan ${branchName}`, gitOpts);
      } catch {
        runGit(`checkout ${branchName}`, gitOpts);
      }
      // Never replace a non-empty backup with an empty one: if this run
      // produced no patch of a kind (e.g. everything was skipped as too
      // large) but the branch already holds one from an earlier run, keep it.
      // Attempt-local so each retry re-reads the freshly fetched branch.
      const readExisting = (file) => {
        // File-backed read (no 50 MiB stdout cap). Absent => '', failed read of a
        // present file => throw so the old patch is never silently dropped.
        try {
          runGit(`cat-file -e HEAD:${file}`, gitOpts);
        } catch {
          return '';
        }
        return runGitToFile(`show HEAD:${file}`, { ...gitOpts, trim: false });
      };
      const diffPatch = collectedDiffPatch || readExisting(DIFF_FILE);
      const commitsPatch = collectedCommitsPatch || readExisting(COMMITS_FILE);
      // --ignore-unmatch (not allowFailure) so a brand-new orphan with
      // nothing tracked yet is fine, but any other rm failure still throws
      // instead of silently leaving the target repo's own tree staged below.
      runGit('rm -rf --ignore-unmatch .', gitOpts);

      if (diffPatch) fs.writeFileSync(path.join(worktreeDir, DIFF_FILE), diffPatch, 'utf8');
      if (commitsPatch) fs.writeFileSync(path.join(worktreeDir, COMMITS_FILE), commitsPatch, 'utf8');
      if (fileListing) fs.writeFileSync(path.join(worktreeDir, FILE_LISTING_FILE), fileListing, 'utf8');
      if (transcriptFiles.length > 0) {
        const transcriptDir = path.join(worktreeDir, TRANSCRIPT_DIR);
        fs.mkdirSync(transcriptDir, { recursive: true });
        for (const file of transcriptFiles) {
          try {
            copyTranscriptTruncated(file.path, path.join(transcriptDir, file.name));
          } catch (err) {
            console.warn(`::warning::Could not copy transcript ${file.path}: ${err.message}`);
          }
        }
      }

      runGit('add -A', gitOpts);
      // --allow-empty: re-backing up an identical stalled state (e.g. a
      // retained backup after a failed restore, then a run that changes
      // nothing) would otherwise fail with "nothing to commit" and
      // red-flag a backup that's already correctly stored. clearBackup
      // already does the same.
      runGit(`commit --allow-empty -m "workspace-backup: ${targetRepo} #${issueNumber} at ${new Date().toISOString()}"`, gitOpts);
    });
    console.log(`Pushed workspace backup to the-intern-data:${branchName}`);
  } catch (err) {
    console.error(`::error::Failed to save workspace backup for ${targetRepo} #${issueNumber}: ${err.message}`);
    process.exitCode = 1;
  } finally {
    // See the matching comment in clearBackup: don't leave the backup branch
    // fetchable from inside the worktree's (target checkout's) object store.
    runGit(`branch -D ${branchName}`, { ...gitOpts, allowFailure: true });
    runGit(`worktree remove --force "${worktreeDir}"`, { allowFailure: true });
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
}

// Reads (never checks out) diff.patch/commits.patch off the backup branch, if
// it exists. Safe to call from any git repo, including the target checkout
// the restore step is about to apply onto.
async function fetchBackup(targetRepo, issueNumber) {
  if (!targetRepo || !issueNumber) return { found: false, diffPatch: '', commitsPatch: '' };
  ensureSafeDirectory();

  let remoteUrl;
  try {
    remoteUrl = await resolveDataRepoRemoteUrl();
  } catch (err) {
    console.warn(`Skipping workspace-backup fetch: ${err.message}`);
    return { found: false, diffPatch: '', commitsPatch: '' };
  }
  if (!remoteUrl) return { found: false, diffPatch: '', commitsPatch: '' };

  // Fetched into a scratch ref outside refs/heads rather than a same-named
  // local branch: this runs directly in cwd, the target-repo checkout, right
  // before the agent runs with a push token for that repo. A normal branch
  // ref would sit in target/.git and be reachable — and pushable (`git push
  // --all`/`--mirror`) — by the agent for the rest of the run. The ref is
  // deleted again once we're done reading from it, below.
  const branchName = getBranchName(targetRepo, issueNumber);
  const scratchRef = `refs/workspace-backup-fetch/${sanitizeSlug(issueNumber)}`;
  try {
    runGit(`${CLEAR_TARGET_REPO_EXTRAHEADER} fetch ${remoteUrl} ${branchName}:${scratchRef}`);
  } catch (err) {
    if (!/couldn't find remote ref/i.test(err.message)) {
      console.warn(`::warning::Could not fetch workspace backup branch ${branchName}: ${err.message}`);
    } else {
      console.log(`No workspace backup found for ${branchName}`);
    }
    return { found: false, diffPatch: '', commitsPatch: '' };
  }

  try {
    const diffPatch = runGit(`show ${scratchRef}:${DIFF_FILE}`, { allowFailure: true, trim: false });
    const commitsPatch = runGit(`show ${scratchRef}:${COMMITS_FILE}`, { allowFailure: true, trim: false });
    const found = Boolean(diffPatch || commitsPatch);
    if (found) console.log(`Retrieved workspace backup from the-intern-data: ${branchName}`);
    else console.log(`Workspace backup branch ${branchName} exists but has nothing to restore.`);

    return { found, diffPatch, commitsPatch, branchName };
  } finally {
    runGit(`update-ref -d ${scratchRef}`, { allowFailure: true });
  }
}

// Orchestrates the `always()` post-agent workflow step: decide what (if
// anything) needs backing up in the current cwd (the target-repo checkout),
// then save or clear accordingly.
function restoreFailedMarker(env = process.env) {
  return env.RESTORE_FAILED_MARKER_FILE || '/tmp/workspace-backup-restore-failed';
}

async function runBackupStep(env = process.env) {
  const targetRepo = env.TARGET_REPO || '';
  const issueNumber = env.ISSUE_NUMBER || '';
  if (!targetRepo || !issueNumber) return;

  ensureSafeDirectory();
  const { diffPatch, commitsPatch, fileListing, hasAheadCommits } = collectWorkspaceState({
    baselineShaFile: env.BASELINE_SHA_FILE || '/tmp/stop_hook_baseline_sha.txt',
  });

  if (!diffPatch && !commitsPatch && !fileListing) {
    if (fs.existsSync(restoreFailedMarker(env))) {
      console.log('Restore failed earlier in this run; keeping the backup branch for manual recovery.');
      return;
    }
    console.log('Working tree is clean and there are no unpushed commits; clearing any stale backup.');
    await clearBackup(targetRepo, issueNumber);
    return;
  }

  const transcriptFiles = collectTranscriptFiles({
    homeDir: env.AGENT_HOME_DIR,
    codexEventsFile: env.CODEX_EVENTS_FILE,
  });
  console.log(`Backing up ${diffPatch ? 'uncommitted changes' : ''}${diffPatch && commitsPatch ? ' and ' : ''}${commitsPatch ? 'unpushed commits' : ''} for ${targetRepo}#${issueNumber}.`);
  await saveBackup(targetRepo, issueNumber, { diffPatch, commitsPatch, transcriptFiles, fileListing, hasAheadCommits });
}

// Runs `git <args>` in cwd with `patch` on stdin (no patch file on disk).
// With `user` set, runs it as that user through `su` with a minimal
// environment, so none of this process's credentials are inherited.
function applyPatchGit(args, patch, user, { cwd = process.cwd(), execFn = execFileSync } = {}) {
  const opts = { cwd, input: patch, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: LARGE_BUFFER };
  try {
    if (!user) return execFn('git', args, opts);
    if (!/^[a-z_][a-z0-9_-]*$/.test(user)) throw new Error(`invalid RESTORE_AS_USER "${user}"`);
    // One quoted command string: su hands it to the shell verbatim, so git's
    // own `-c` options are never parsed as options to su.
    const quote = (a) => `'${String(a).replace(/'/g, `'\\''`)}'`;
    return execFn('su', [user, '-s', '/bin/bash', '-c', `exec git ${args.map(quote).join(' ')}`], {
      ...opts,
      env: {
        PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        HOME: `/home/${user}`,
      },
    });
  } catch (err) {
    const detail = (err.stderr || err.message || '').toString().trim();
    throw new Error(`git ${args.filter(a => !a.startsWith('user.')).join(' ')} failed: ${redactUrl(detail)}`);
  }
}

// Orchestrates the pre-agent restore step: fetch, replay commits then apply
// the uncommitted diff onto cwd (the fresh target-repo checkout). Clears the
// backup branch only once everything that was present replayed/applied
// cleanly — so a third stalled run never reapplies the same stale patch on
// top of newer work (issue #115) — but leaves it in place on any failure, so
// a conflicting apply doesn't silently discard the only copy of the agent's
// prior work; a human can recover it from the backup branch manually.
async function runRestoreStep(env = process.env) {
  const targetRepo = env.TARGET_REPO || '';
  const issueNumber = env.ISSUE_NUMBER || '';
  if (!targetRepo || !issueNumber) {
    writeOutput('restored', 'false');
    return;
  }

  // The patches were authored by an earlier agent session, so applying them
  // is replaying agent-controlled input: as root that only ever happens with
  // privileges dropped to RESTORE_AS_USER (the isolated agent user). Root
  // without one refuses and leaves the backup in place.
  const restoreUser = env.RESTORE_AS_USER || '';
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot && !restoreUser) {
    console.error('::error::Refusing to apply an agent-authored workspace backup as root; set RESTORE_AS_USER.');
    writeOutput('restored', 'false');
    process.exitCode = 1;
    return;
  }
  const checkoutDir = process.cwd();
  if (!restoreUser) return restoreInto(checkoutDir, '', targetRepo, issueNumber);

  // With a restore user, the checkout already belongs to that user. This
  // process holds the data-repo credential, so it runs its own git (fetch,
  // clear) in a scratch repository and only the unprivileged apply touches
  // the checkout: nothing root-owned is left in the checkout's .git, and no
  // root git command reads the checkout's config.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-backup-scratch-'));
  try {
    execFileSync('git', ['init', '-q', scratch], { stdio: 'ignore' });
    execFileSync('git', ['-C', scratch, '-c', 'user.name=the-intern-bot[bot]', '-c', 'user.email=308992161+the-intern-bot[bot]@users.noreply.github.com', 'commit', '-q', '--allow-empty', '-m', 'scratch'], { stdio: 'ignore' });
    process.chdir(scratch);
    return await restoreInto(checkoutDir, restoreUser, targetRepo, issueNumber);
  } finally {
    process.chdir(checkoutDir);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// Fetch and clear run in cwd; the patches are applied in `checkoutDir`.
async function restoreInto(checkoutDir, restoreUser, targetRepo, issueNumber) {
  ensureSafeDirectory();
  fs.rmSync(restoreFailedMarker(env), { force: true });
  const backup = await fetchBackup(targetRepo, issueNumber);
  if (!backup.found) {
    writeOutput('restored', 'false');
    return;
  }

  let restoredSomething = false;
  let restoreFailed = false;
  const applyOpts = { cwd: checkoutDir };

  if (backup.commitsPatch) {
    try {
      // `git am` needs a committer identity even though the patch carries
      // its own author, and this restore step runs before the dispatcher
      // configures one in the target checkout (that happens later, inside
      // "Run agent") — set it inline for just this command instead.
      applyPatchGit(['-c', 'user.name=the-intern-bot[bot]', '-c', 'user.email=308992161+the-intern-bot[bot]@users.noreply.github.com', 'am', '--3way'], backup.commitsPatch, restoreUser, applyOpts);
      restoredSomething = true;
      console.log('Restored previously unpushed commits from backup.');
    } catch (err) {
      try { applyPatchGit(['am', '--abort'], '', restoreUser, applyOpts); } catch { /* nothing in progress */ }
      restoreFailed = true;
      console.warn(`::warning::Could not replay backed-up commits cleanly, they were left on the backup branch's history but not applied: ${err.message}`);
    }
  }

  if (backup.diffPatch) {
    try {
      applyPatchGit(['apply', '--whitespace=nowarn', '-'], backup.diffPatch, restoreUser, applyOpts);
      restoredSomething = true;
      console.log('Restored previously uncommitted changes from backup.');
    } catch (err) {
      restoreFailed = true;
      console.warn(`::warning::Could not apply backed-up uncommitted diff cleanly: ${err.message}`);
    }
  }

  writeOutput('restored', restoredSomething ? 'true' : 'false');

  if (restoreFailed) {
    try { fs.writeFileSync(restoreFailedMarker(env), '1'); } catch { /* best-effort */ }
    console.warn(`::warning::Leaving backup branch ${backup.branchName} in place — part of the restore failed, so it needs manual recovery instead of being auto-cleared.`);
    return;
  }

  await clearBackup(targetRepo, issueNumber);
}

if (require.main === module) {
  const mode = process.argv[2];

  (async () => {
    if (mode === 'backup') {
      await runBackupStep(process.env);
    } else if (mode === 'restore') {
      await runRestoreStep(process.env);
    } else {
      console.error(`Unknown mode "${mode}"; expected "backup" or "restore".`);
      process.exitCode = 1;
    }
  })().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = {
  getBranchName,
  getCommitsBranchName,
  collectWorkspaceState,
  collectTranscriptFiles,
  saveBackup,
  fetchBackup,
  clearBackup,
  runBackupStep,
  runRestoreStep,
  applyPatchGit,
};
