'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseGit, gitArgs } = require('../lib/safe-git');

test('git console accepts the allowlisted commands', () => {
  assert.deepEqual(parseGit(`
# fix a diverged branch
git fetch origin
git merge --no-ff origin/main
git rebase --autostash origin/main
rebase --abort
git reset --hard origin/main
git clean -fd
git log --oneline --graph -n 10
git stash
git lfs pull
`), [
    ['fetch', 'origin'],
    ['merge', '--no-ff', '--no-edit', 'origin/main'],
    ['rebase', '--autostash', 'origin/main'],
    ['rebase', '--abort'],
    ['reset', '--hard', 'origin/main'],
    ['clean', '-fd'],
    ['log', '--oneline', '--graph', '-n', '10'],
    ['stash'],
    ['lfs', 'pull']
  ]);
  const args = gitArgs(['status']);
  assert.ok(args.includes('core.editor=true') && args.some(item => item.startsWith('core.hooksPath=')));
  assert.equal(args[args.length - 1], 'status');
});

test('git console rejects anything that could run programs or leave the clone', () => {
  const rejected = [
    '', 'git', 'git push origin main', 'git config core.sshCommand x', 'git -c core.sshCommand=evil fetch',
    'git fetch --upload-pack=evil', 'git fetch origin --exec=x', 'git clean -fdx', 'git clean -x', 'git clean',
    'git merge', 'git rebase', 'git merge --abort origin/main', 'git reset --hard ../x', 'git merge -X theirs origin/main',
    'git status; rm -rf /', 'git log | sh', 'git diff $(id)', 'git checkout -b x', 'git stash apply', 'git pull origin main extra',
    'git fetch "origin"', 'git log -n abc', 'git rebase -i origin/main', 'git reset --hard --merge',
    'git lfs', 'git lfs install', 'git lfs pull --include=x', 'git lfs pull origin extra', 'git lfs push origin'
  ];
  for (const text of rejected) assert.throws(() => parseGit(text), undefined, text);
  assert.throws(() => parseGit('git status\nrm -rf /'), /^Error: Line 2:/);
});
