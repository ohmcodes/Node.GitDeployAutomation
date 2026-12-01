'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { createMetricsService } = require('../lib/metrics');

test('metrics report disk capacity and Docker storage', async () => {
  const calls = [];
  const exec = async (program, args) => {
    calls.push([program, ...args].join(' '));
    return { stdout: 'WARNING: ignored\n{"Type":"Images","TotalCount":"5","Active":"2","Size":"1.2GB","Reclaimable":"800MB (66%)"}\n{"Type":"Build Cache","TotalCount":"9","Active":"0","Size":"300MB","Reclaimable":"300MB"}\n' };
  };
  const { metrics } = createMetricsService({ getRepos: () => [], location: () => '', exec, dataDir: os.tmpdir(), diskPaths: [os.tmpdir(), '/does/not/exist'] });
  const first = await metrics();
  assert.equal(first.disks.length, 2, 'duplicate folders are listed once');
  const [data, missing] = first.disks;
  assert.equal(data.label, 'Git Deploy data (DATA_DIR)');
  assert.ok(data.total > 0 && data.used >= 0 && data.free >= 0 && data.used + data.free === data.total);
  assert.match(missing.error, /Disk usage unavailable/);
  assert.deepEqual(first.dockerStorage, { pending: true });
  await new Promise(resolve => setImmediate(resolve));
  const second = await metrics();
  assert.deepEqual(second.dockerStorage.items[0], { type: 'Images', count: '5', active: '2', size: '1.2GB', reclaimable: '800MB (66%)' });
  assert.equal(second.dockerStorage.items.length, 2);
  await metrics();
  assert.equal(calls.filter(call => call.startsWith('docker system df')).length, 1, 'docker system df is cached');
});

test('Docker storage errors are reported, not thrown', async () => {
  const exec = async () => { throw new Error('Cannot connect to the Docker daemon'); };
  const { metrics } = createMetricsService({ getRepos: () => [], location: () => '', exec, dataDir: os.tmpdir() });
  await metrics();
  await new Promise(resolve => setImmediate(resolve));
  assert.match((await metrics()).dockerStorage.error, /Cannot connect/);
});
