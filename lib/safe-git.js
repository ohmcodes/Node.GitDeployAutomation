'use strict';

// "Git console": a small allowlist of git commands run in a repository's clone, without a shell.
// Git can execute programs through options (-c, --upload-pack, --exec, aliases, hooks), and Git
// Deploy runs as root with the Docker socket, so only the subcommands and flags below are accepted
// and every command is run with hooks, editors and pagers disabled (see gitArgs).
//
// One command per line, an optional leading "git" is ignored, blank lines and # lines are skipped:
//   status [-s|-sb]            log [--oneline --graph --decorate --all -n N]   diff [--stat --name-only] [ref]
//   fetch [--prune] [origin [branch]]
//   pull [--ff-only|--no-ff|--rebase|--no-rebase] [origin [branch]]
//   merge [--no-ff|--ff|--ff-only|--squash|--no-edit] <ref>   merge --abort
//   rebase [--autostash] <ref>   rebase --abort|--continue|--skip
//   reset [--hard|--soft|--mixed] [ref]        clean -f|-fd|-n|-nd  (never -x: it would delete .env)
//   stash [push|pop|list|drop]   cherry-pick --abort   revert --abort
//   lfs pull [origin]          (downloads Git LFS files; needs git-lfs in the image)
const FORBIDDEN = /[;&|`$<>(){}\\\r\x00-\x08\x0b-\x1f\x7f]/;
const REF = /^(?![-/])(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9_@+.\/-]{1,200}$/;
const MAX_LINES = 20;

const SPECS = {
  status: { flags: ['-s', '-sb', '--short', '--branch'], max: 0 },
  log: { flags: ['--oneline', '--graph', '--decorate', '--all', '--stat'], number: true, max: 1 },
  diff: { flags: ['--stat', '--name-only', '--name-status', '--cached'], max: 1 },
  fetch: { flags: ['--prune', '--tags', '--all'], max: 2 },
  pull: { flags: ['--ff-only', '--no-ff', '--rebase', '--no-rebase', '--autostash', '--no-edit'], max: 2 },
  merge: { flags: ['--no-ff', '--ff', '--ff-only', '--squash', '--no-edit', '--abort'], max: 1 },
  rebase: { flags: ['--autostash', '--abort', '--continue', '--skip'], max: 1 },
  reset: { flags: ['--hard', '--soft', '--mixed'], max: 1 },
  'cherry-pick': { flags: ['--abort'], max: 0 },
  revert: { flags: ['--abort'], max: 0 }
};
const STASH = ['push', 'pop', 'list', 'drop'];
const CONTINUING = ['--abort', '--continue', '--skip'];

function tokenize(line) {
  const tokens = line.trim().split(/\s+/).filter(Boolean);
  if (tokens[0] === 'git') tokens.shift();
  return tokens;
}

function parseLine(line) {
  if (FORBIDDEN.test(line) || /["']/.test(line)) throw new Error('quotes, shell features and control characters are not allowed');
  const [command, ...rest] = tokenize(line);
  if (command === 'stash') {
    if (rest.length > 1 || (rest[0] && !STASH.includes(rest[0]))) throw new Error('stash takes one of: push, pop, list, drop');
    return ['stash', ...rest];
  }
  if (command === 'lfs') {
    if (rest[0] !== 'pull' || rest.length > 2 || (rest[1] && !REF.test(rest[1]))) throw new Error('lfs allows only: lfs pull [remote]');
    return ['lfs', ...rest];
  }
  if (command === 'clean') {
    if (!rest.length || !rest.every(flag => /^-[fdn]+$/.test(flag))) throw new Error('clean allows -f, -d and -n only (-x would delete ignored files such as .env)');
    const letters = rest.join('').replace(/-/g, '');
    if (!letters.includes('f') && !letters.includes('n')) throw new Error('clean needs -f (or -n for a dry run)');
    return ['clean', ...rest];
  }
  const spec = SPECS[command];
  if (!spec) throw new Error(`"${command || ''}" is not allowed. Allowed: ${[...Object.keys(SPECS), 'stash', 'clean', 'lfs pull'].join(', ')}`);
  const flags = [];
  const positional = [];
  for (let index = 0; index < rest.length; index++) {
    const item = rest[index];
    if (spec.number && item === '-n') {
      const count = rest[++index];
      if (!/^\d{1,3}$/.test(count || '')) throw new Error('-n takes a number');
      flags.push('-n', count);
    } else if (spec.number && /^-\d{1,3}$/.test(item)) flags.push(item);
    else if (item.startsWith('-')) {
      if (!spec.flags.includes(item)) throw new Error(`${command} does not allow ${item}`);
      flags.push(item);
    } else {
      if (!REF.test(item)) throw new Error(`"${item}" is not a valid branch or commit name`);
      positional.push(item);
    }
  }
  if (positional.length > spec.max) throw new Error(`${command} takes at most ${spec.max} name${spec.max === 1 ? '' : 's'}`);
  if (flags.some(flag => CONTINUING.includes(flag)) && (positional.length || flags.length > 1)) throw new Error(`${flags[0]} stands alone`);
  if (['merge', 'rebase'].includes(command) && !positional.length && !flags.some(flag => CONTINUING.includes(flag))) throw new Error(`${command} needs a branch or commit, for example origin/main`);
  if (command === 'merge' && !flags.includes('--abort') && !flags.includes('--no-edit')) flags.push('--no-edit');
  return [command, ...flags, ...positional];
}

// Returns the git argument lists, or throws an Error naming the first bad line.
function parseGit(text) {
  if (typeof text !== 'string') throw new Error('Commands must be text');
  const commands = [];
  text.split('\n').forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    try {
      commands.push(parseLine(line));
    } catch (error) {
      throw new Error(`Line ${index + 1}: ${error.message}`);
    }
  });
  if (!commands.length) throw new Error('Enter at least one git command');
  if (commands.length > MAX_LINES) throw new Error(`At most ${MAX_LINES} commands at a time`);
  return commands;
}

// Safety options placed before the subcommand: no hooks, no editor, no pager, no fsmonitor.
function gitArgs(args) {
  return ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '-c', 'core.editor=true', '-c', 'core.pager=cat',
    '-c', 'core.fsmonitor=false', '-c', 'user.name=Git Deploy', '-c', 'user.email=git-deploy@localhost', ...args];
}

module.exports = { parseGit, gitArgs };
