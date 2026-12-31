// CLI over lib/agent-file.js for workflow shell steps that run as root and
// need the content of a file the agent user could have written:
//
//   node "$TRUSTED_DIR/scripts/read-agent-file.js" /tmp/result.json | jq ...
//   node "$TRUSTED_DIR/scripts/read-agent-file.js" --exists /tmp/telegram-sent
//
// Prints the file to stdout. Exits 1 (printing nothing to stdout) when the
// file is missing or is anything other than a plain regular file reached
// without symlinks. Never use cat/jq/`[ -f ]` on such a path directly.
const { readAgentFile, isAgentRegularFile } = require('./lib/agent-file.js');

function main(argv = process.argv.slice(2)) {
  const exists = argv[0] === '--exists';
  const file = exists ? argv[1] : argv[0];
  if (!file) {
    console.error('Usage: node read-agent-file.js [--exists] <path>');
    return 2;
  }
  if (exists) return isAgentRegularFile(file) ? 0 : 1;
  try {
    process.stdout.write(readAgentFile(file, { encoding: null }));
    return 0;
  } catch (err) {
    console.error(err.code === 'ENOENT' ? `${file} does not exist` : err.message);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { main };
