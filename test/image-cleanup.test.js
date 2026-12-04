'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createImageCleanup } = require('../lib/image-cleanup');

const id = letter => `sha256:${letter.repeat(64)}`;

function setup({ tags = {}, failRm = [], psFails = false } = {}) {
  const calls = [];
  const log = [];
  const exec = async (program, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'compose') { if (psFails) throw new Error('no daemon'); return { stdout: 'aaaaaaaaaaaa\nbbbbbbbbbbbb\n' }; }
    if (args[0] === 'inspect') return { stdout: `${id('1')}\n${id('2')}\n${id('1')}\n` };
    if (args[0] === 'image' && args[1] === 'inspect') return { stdout: `${tags[args[4]] ?? 0}\n` };
    if (args[0] === 'image' && args[1] === 'rm') { if (failRm.includes(args[2])) throw new Error('in use'); return { stdout: '' }; }
    throw new Error(`unexpected ${args}`);
  };
  return { calls, log, ...createImageCleanup({ exec, childEnv: () => ({}), append: (repo, text) => log.push(text) }) };
}

test('snapshot records the distinct image IDs of the project containers', async () => {
  const { snapshot } = setup();
  assert.deepEqual([...await snapshot({}, '.')].sort(), [id('1'), id('2')]);
});

test('cleanup removes untagged images, keeps tagged and in-use ones, never forces', async () => {
  const { calls, log, snapshot, cleanup } = setup({ tags: { [id('1')]: 1 }, failRm: [id('3')] });
  await cleanup({}, '.', new Set([id('1'), id('2'), id('3')]));
  assert.deepEqual(calls.filter(call => call.startsWith('image rm')), [`image rm ${id('2')}`, `image rm ${id('3')}`]);
  assert.ok(calls.filter(call => call.startsWith('image rm')).every(call => call.split(' ').length === 3));
  assert.match(log.join(''), /removed 1 old image; kept 2/);
});

test('a failed snapshot skips cleanup instead of failing the deployment', async () => {
  const { calls, log, snapshot, cleanup } = setup({ psFails: true });
  const before = await snapshot({}, '.');
  assert.equal(before, null);
  await cleanup({}, '.', before);
  assert.match(log.join(''), /Skipping/);
  assert.ok(!calls.some(call => call.startsWith('image rm')));
});
