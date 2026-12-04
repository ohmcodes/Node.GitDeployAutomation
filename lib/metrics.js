'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Disk capacity comes from statfs on folders Git Deploy can see. DATA_DIR is a bind mount from the
// host (/srv/git-deploy in compose.yaml), so its numbers are the host disk that holds the clones.
// DISK_PATHS (comma-separated) adds more mounted folders. Docker's own storage (images, containers,
// volumes, build cache) comes from `docker system df`, which can take seconds, so it is refreshed in
// the background at most every DOCKER_DF_INTERVAL and the last result is served meanwhile.
const DOCKER_DF_INTERVAL = 5 * 60 * 1000;
// Metrics commands must never pile up: each is capped at 10 seconds, and concurrent requests
// (several open browser tabs, a slow Docker daemon) share one in-flight collection.
const METRICS_COMMAND_TIMEOUT = 10 * 1000;

function diskUsage(label, folder) {
  try {
    const stat = fs.statfsSync(folder);
    const total = stat.blocks * stat.bsize;
    const free = stat.bavail * stat.bsize;
    // used = total - free-for-everyone, so reserved root blocks count as used (like `df`'s Use%).
    return { label, path: folder, total, used: total - free, free };
  } catch (error) {
    return { label, path: folder, error: `Disk usage unavailable: ${error.code || error.message}` };
  }
}

function createMetricsService({ getRepos, location, exec, dataDir, diskPaths = [], env = () => { const copy = { ...process.env }; delete copy.DEPLOY_TOKEN; return copy; } }) {
  let previousHostCpu;
  let previousRuntimeCpu;
  let dockerStorage = null;
  let dockerStorageTime = 0;
  let dockerStorageRunning = false;

  function disks() {
    const list = [];
    const seen = new Set();
    for (const [label, folder] of [['Git Deploy data (DATA_DIR)', dataDir], ...diskPaths.map(folder => [folder, folder])]) {
      if (!folder || seen.has(folder)) continue;
      seen.add(folder);
      list.push(diskUsage(label, folder));
    }
    return list;
  }

  function refreshDockerStorage() {
    if (dockerStorageRunning || Date.now() - dockerStorageTime < DOCKER_DF_INTERVAL) return;
    dockerStorageRunning = true;
    exec('docker', ['system', 'df', '--format', '{{json .}}'], { env: env(), maxBuffer: 1024 * 1024, commandTimeout: METRICS_COMMAND_TIMEOUT })
      .then(({ stdout }) => {
        const items = String(stdout).split('\n').map(line => line.trim()).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
          .map(item => ({ type: item.Type, count: item.TotalCount, active: item.Active, size: item.Size, reclaimable: item.Reclaimable }));
        dockerStorage = items.length ? { items, updated: new Date().toISOString() } : { error: 'docker system df returned no data' };
      })
      .catch(error => { dockerStorage = { error: `Docker storage unavailable: ${error.message}` }; })
      .finally(() => { dockerStorageRunning = false; dockerStorageTime = Date.now(); });
  }
  function hostMetrics() {
    const proc = process.env.HOST_PROC_DIR;
    if (!proc) return { error: 'Host metrics require HOST_PROC_DIR to point to the Docker host proc filesystem.' };
    try {
      const cpu = fs.readFileSync(path.join(proc, 'stat'), 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
      if (cpu.length < 4 || cpu.some(value => !Number.isFinite(value))) throw new Error('Invalid host CPU data');
      const total = cpu.slice(0, 8).reduce((sum, value) => sum + value, 0);
      const idle = cpu[3] + (cpu[4] || 0);
      const deltaTotal = previousHostCpu ? total - previousHostCpu.total : 0;
      const cpuPercent = deltaTotal > 0 ? 100 * (1 - (idle - previousHostCpu.idle) / deltaTotal) : null;
      previousHostCpu = { total, idle };
      const memory = fs.readFileSync(path.join(proc, 'meminfo'), 'utf8');
      const totalMatch = memory.match(/^MemTotal:\s+(\d+)\s+kB/m);
      const availableMatch = memory.match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (!totalMatch || !availableMatch) throw new Error('Host memory information unavailable');
      return { cpuPercent, memoryTotal: Number(totalMatch[1]) * 1024, memoryUsed: (Number(totalMatch[1]) - Number(availableMatch[1])) * 1024 };
    } catch (error) {
      return { error: `Host metrics unavailable: ${error.message}` };
    }
  }

  let inFlight = null;
  function metrics() {
    if (inFlight) return inFlight;
    inFlight = collectMetrics().finally(() => { inFlight = null; });
    return inFlight;
  }

  async function collectMetrics() {
    const usage = process.cpuUsage();
    const now = process.hrtime.bigint();
    const runtimeCpu = previousRuntimeCpu ? 100 * ((usage.user + usage.system) - previousRuntimeCpu.used) / (Number(now - previousRuntimeCpu.time) / 1000) : null;
    previousRuntimeCpu = { used: usage.user + usage.system, time: now };
    const result = {
      runtime: { cpuPercent: runtimeCpu, rss: process.memoryUsage().rss, heapUsed: process.memoryUsage().heapUsed, uptime: process.uptime(), platform: os.platform() },
      host: hostMetrics(),
      disks: disks(),
      dockerStorage: dockerStorage || { pending: true },
      containers: []
    };
    refreshDockerStorage();
    for (const repo of getRepos()) {
      if ((!repo.lastDeployed && !repo.composeAttempted) || !fs.existsSync(path.join(location(repo), '.git'))) continue;
      try {
        const options = { cwd: location(repo), env: { ...process.env }, maxBuffer: 2 * 1024 * 1024, commandTimeout: METRICS_COMMAND_TIMEOUT };
        delete options.env.DEPLOY_TOKEN;
        const ids = (await exec('docker', ['compose', 'ps', '-q'], options)).stdout.trim().split(/\s+/).filter(Boolean);
        if (!ids.length) continue;
        const output = (await exec('docker', ['stats', '--no-stream', '--format', '{{json .}}', ...ids], options)).stdout.trim();
        for (const line of output.split('\n').filter(Boolean)) {
          const stat = JSON.parse(line);
          result.containers.push({ repoId: repo.id, id: stat.ID, name: stat.Name, cpu: stat.CPUPerc, memory: stat.MemUsage, memoryPercent: stat.MemPerc, network: stat.NetIO, block: stat.BlockIO });
        }
      } catch (error) {
        result.containers.push({ repoId: repo.id, error: `Container metrics unavailable: ${error.message}` });
      }
    }
    return result;
  }


  return { metrics };
}

module.exports = { createMetricsService };
