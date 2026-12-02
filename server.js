'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { exec } = require('./lib/commands');
const { validUrl, validBranch, validTokenAuth } = require('./lib/validation');
const { createRepositoryService, childEnv } = require('./lib/repositories');
const { createMetricsService } = require('./lib/metrics');
const { createSessions } = require('./lib/sessions');
const { createRouter } = require('./lib/router');
const { createConsoles } = require('./lib/consoles');
const { createAssistant } = require('./lib/assistant');
const { send, body, optionalBody, createServer } = require('./lib/http');

const root = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const reposDir = path.join(root, 'repos');
const stateFile = path.join(root, 'state.json');
const activityFile = path.join(root, 'activity.json');
const credentialsDir = path.join(root, 'credentials');
const token = process.env.DEPLOY_TOKEN || '';
const interval = Number(process.env.POLL_INTERVAL_SECONDS || 60);
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
// Claude ("Ask Claude"). The key is taken out of process.env right away so no git, docker or
// deployed-project process can ever inherit it.
const anthropicKey = process.env.ANTHROPIC_API_KEY || '';
const claudeModel = process.env.CLAUDE_MODEL || 'claude-opus-5-5';
const claudeEffort = process.env.CLAUDE_EFFORT || 'high';
for (const key of Object.keys(process.env)) if (/^ANTHROPIC_/i.test(key)) delete process.env[key];

if (token.length < 16) throw new Error('DEPLOY_TOKEN must be at least 16 characters');
if (!Number.isInteger(interval) || interval < 10) throw new Error('POLL_INTERVAL_SECONDS must be an integer of at least 10');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535');
if (!/^[a-z0-9][a-z0-9.-]{2,63}$/i.test(claudeModel)) throw new Error('CLAUDE_MODEL must be a Claude model ID such as claude-opus-5-5');
if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(claudeEffort)) throw new Error('CLAUDE_EFFORT must be low, medium, high, xhigh or max');
fs.mkdirSync(reposDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(credentialsDir, { recursive: true, mode: 0o700 });
let repos = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : [];
if (!Array.isArray(repos)) throw new Error('Invalid state file');
let activity = fs.existsSync(activityFile) ? JSON.parse(fs.readFileSync(activityFile, 'utf8')) : [];
if (!Array.isArray(activity)) throw new Error('Invalid activity file');
const active = new Set();
function save() {
  const tmp = `${stateFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(repos, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, stateFile);
}

for (const repo of repos) {
  if (['cloning', 'pulling', 'deploying', 'rebuilding', 'checking', 'removing'].includes(repo.status)) {
    if (repo.status === 'cloning') repo.cloneFailed = true;
    repo.status = 'error';
    repo.message = 'Operation interrupted by restart. Deploy manually to retry.';
  }
}
save();

// `activityOnly`: the text already reached repo.log through stream(), so only record it in the feed.
function append(repo, text, { activityOnly = false } = {}) {
  if (!text) return;
  if (!activityOnly) repo.log = ((repo.log || '') + text).slice(-40000);
  activity.push({ time: new Date().toISOString(), repoId: repo.id, url: repo.url, text: text.slice(-40000) });
  activity = activity.slice(-200);
  const tmp = `${activityFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(activity), { mode: 0o600 });
  fs.renameSync(tmp, activityFile);
  save();
}

// Live command output for the card log. Updates memory immediately (the dashboard polls it)
// and writes the state file at most once a second, since builds can print thousands of lines.
let streamSave = null;
function stream(repo, text) {
  repo.log = ((repo.log || '') + text).slice(-40000);
  if (!streamSave) streamSave = setTimeout(() => {
    streamSave = null;
    try { save(); } catch (error) { console.error('Unable to save live log:', error.message); }
  }, 1000);
}

const { writeEnv, savePendingEnv, pendingEnvPath, credentialsPath, location, run, clone, pull, gitConsole, deploy, check, pageDomain, publishedPorts, dockerOutput, managedContainers } =
  createRepositoryService({ reposDir, credentialsDir, active, save, append, stream, exec });
const { metrics } = createMetricsService({ getRepos: () => repos, location, exec, dataDir: root,
  diskPaths: String(process.env.DISK_PATHS || '').split(',').map(item => item.trim()).filter(item => path.isAbsolute(item)) });

const auth = createSessions({ root, token, send, body });
const consoles = createConsoles({ auth, repos, append });
const assistant = createAssistant({ repos, apiKey: anthropicKey, model: claudeModel, effort: claudeEffort,
  services: { location, managedContainers, dockerOutput, exec, childEnv, credentialsPath } });
const route = createRouter({ repos, getActivity: () => activity, active, credentialsDir, save, append, exec, writeEnv, savePendingEnv, pendingEnvPath,
  credentialsPath, location, run, clone, pull, gitConsole, deploy, pageDomain, publishedPorts, dockerOutput, managedContainers,
  metrics, validUrl, validBranch, validTokenAuth, auth, send, body, optionalBody, consoles, assistant });
const server = createServer(route);
consoles.attach(server);

server.listen(port, host, () => console.log(`Git Deploy listening on ${host}:${port}`));
setInterval(() => {
  for (const repo of repos) {
    if (repo.watching && repo.lastDeployed && repo.status === 'deployed' && !active.has(repo.id)) void check(repo);
  }
}, interval * 1000).unref();
