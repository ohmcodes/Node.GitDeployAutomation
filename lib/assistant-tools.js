'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validOwner, validOwnerPaths } = require('./file-owner');

// Tools Claude can call while debugging one repository. Everything here is READ-ONLY, except
// `propose_action`, which only records a suggestion: the person runs it from the chat panel
// through the normal endpoints (and the normal authenticator confirmation). See
// docs/CLAUDE-ASSISTANT.md for the reasoning.

const OUTPUT_LIMIT = 20000;
const REDACTED = '[REDACTED]';
// Variable / field names whose values are treated as secret. Covers *_PASS, PWD, *_KEY (JWT_KEY,
// APP_KEY, ACCESS_KEY…), *_AUTH / basicauth labels, DSNs and session settings.
const SECRET_WORDS = 'secret|token|passw(?:or)?d|passwd|(?<![a-z])pass(?![a-z])|pwd|(?<![a-z])key(?![a-z])|api[_-]?key|credential|auth|cookie|session|salt|signature|dsn';
const SECRET_NAME = new RegExp(`(${SECRET_WORDS})`, 'i');
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
// KEY=value, KEY: value, "key": "value" where the key name looks secret.
const SECRET_ASSIGNMENT = new RegExp(`(["']?)([A-Za-z0-9_.-]*?(?:${SECRET_WORDS})[A-Za-z0-9_.-]*)\\1(\\s*[=:]\\s*)("[^"\\n]*"|'[^'\\n]*'|[^\\s,}\\n]+)`, 'gi');
// --password value, and "--password","value" in inspect Cmd/Entrypoint arrays.
const SECRET_FLAG = new RegExp(`(--?[A-Za-z0-9_-]*(?:${SECRET_WORDS})[A-Za-z0-9_-]*)("\\s*,\\s*"|\\s+)([^\\s",\\]]+)`, 'gi');
// scheme://user:PASSWORD@host
const URL_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)([^\s@/]+)@/gi;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g;
const ACTIONS = ['redeploy', 'pull', 'restart_container', 'start_container', 'set_file_owner'];

function tail(text, limit = OUTPUT_LIMIT) {
  const value = String(text || '');
  return value.length > limit ? `[…${value.length - limit} earlier characters omitted]\n${value.slice(-limit)}` : value;
}

// [name, value] pairs from KEY=VALUE lines (a .env file). Quotes are removed; comments ignored.
function envPairs(text) {
  const pairs = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    const quoted = value.match(/^(["'])(.*)\1$/);
    value = quoted ? quoted[2] : value.replace(/\s+#.*$/, '');
    if (value) pairs.push([match[1], value]);
  }
  return pairs;
}

// A value is masked everywhere when its variable name looks secret (PASSWORD, API_KEY, …) or the
// value itself looks like a generated key (long, no spaces or slashes, letters and digits).
// Ordinary settings such as NODE_ENV=production or DATA_DIR=/data stay readable for debugging.
function looksGenerated(value) {
  return value.length >= 16 && !/\s/.test(value) && !/^[/.~]/.test(value) && !value.includes('://') &&
    /^[A-Za-z0-9+=_.~:/-]+$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value);
}

function secretValues(pairs) {
  const values = [];
  for (const [name, value] of pairs) {
    if (typeof value !== 'string') continue;
    // Passwords inside connection URLs (DATABASE_URL=postgres://user:pass@db/app).
    for (const match of value.matchAll(URL_PASSWORD)) values.push(match[2]);
    if (value.length >= 6 && (SECRET_NAME.test(name) || looksGenerated(value))) values.push(value);
  }
  return values;
}

// Builds a redact(text) function. Known secret values (the repository .env, environment values
// from the Compose configuration, the stored Git token) are replaced wherever they appear; on top
// of that, anything that looks like `SECRET_NAME=value`, a bearer token or a private key block is
// masked. Short values (under 6 characters, such as "true" or a port) are left alone so the
// output stays readable; they are rarely secrets.
function createRedactor(knownValues = []) {
  const values = [...new Set(knownValues.filter(value => typeof value === 'string' && value.length >= 6))]
    .sort((a, b) => b.length - a.length);
  return function redact(text) {
    let output = String(text || '');
    for (const value of values) output = output.split(value).join(REDACTED);
    // Bearer/Basic first: otherwise "Authorization: Bearer <token>" would only mask the word Bearer.
    return output
      .replace(BEARER, (all, scheme) => `${scheme} ${REDACTED}`)
      .replace(PRIVATE_KEY_BLOCK, `-----${REDACTED} PRIVATE KEY-----`)
      .replace(URL_PASSWORD, (all, prefix) => `${prefix}${REDACTED}@`)
      .replace(SECRET_FLAG, (all, flag, separator) => `${flag}${separator}${REDACTED}`)
      .replace(SECRET_ASSIGNMENT, (all, quote, name, separator) => `${quote}${name}${quote}${separator}${REDACTED}`);
  };
}

// Compose configuration without environment values: keys stay (so Claude can see what is set),
// values are dropped. env_file contents are never read by `compose config`, only resolved into
// `environment`, so this covers them too.
function scrubCompose(config) {
  const copy = JSON.parse(JSON.stringify(config || {}));
  for (const service of Object.values(copy.services || {})) {
    if (service && service.environment && typeof service.environment === 'object') {
      service.environment = Object.fromEntries(Object.keys(service.environment).map(key => [key, REDACTED]));
    }
    if (service && service.build && service.build.args && typeof service.build.args === 'object') {
      service.build.args = Object.fromEntries(Object.keys(service.build.args).map(key => [key, REDACTED]));
    }
    if (service && service.labels && typeof service.labels === 'object' && !Array.isArray(service.labels)) {
      service.labels = Object.fromEntries(Object.entries(service.labels).map(([key, value]) => [key, SECRET_NAME.test(key) ? REDACTED : value]));
    }
    if (service && service.secrets) service.secrets = [].concat(service.secrets).map(item => (typeof item === 'string' ? item : item && item.source));
  }
  delete copy.secrets;
  for (const item of Object.values(copy.configs || {})) if (item && item.content !== undefined) item.content = REDACTED;
  return copy;
}

function composeEnvPairs(config) {
  const pairs = [];
  for (const service of Object.values((config && config.services) || {})) {
    for (const [name, value] of Object.entries((service && service.environment) || {})) pairs.push([name, value]);
    for (const [name, value] of Object.entries((service && service.build && service.build.args) || {})) pairs.push([name, value]);
  }
  return pairs;
}

// The parts of `docker inspect` that matter for debugging. Env becomes names only.
function summarizeInspect(data) {
  const config = data.Config || {};
  const host = data.HostConfig || {};
  return {
    Name: data.Name,
    Image: config.Image,
    State: data.State,
    RestartCount: data.RestartCount,
    User: config.User || '(image default)',
    WorkingDir: config.WorkingDir,
    Entrypoint: config.Entrypoint,
    Cmd: config.Cmd,
    EnvNames: (config.Env || []).map(item => String(item).split('=')[0]),
    Mounts: (data.Mounts || []).map(mount => ({ Type: mount.Type, Source: mount.Source, Destination: mount.Destination, RW: mount.RW, Name: mount.Name })),
    HostConfig: {
      RestartPolicy: host.RestartPolicy, CapAdd: host.CapAdd, CapDrop: host.CapDrop, ReadonlyRootfs: host.ReadonlyRootfs,
      SecurityOpt: host.SecurityOpt, Privileged: host.Privileged, NetworkMode: host.NetworkMode, PortBindings: host.PortBindings,
      Memory: host.Memory, NanoCpus: host.NanoCpus, Tmpfs: host.Tmpfs
    },
    Health: data.State && data.State.Health ? { Status: data.State.Health.Status, Log: (data.State.Health.Log || []).slice(-3) } : undefined
  };
}

const TOOL_DEFINITIONS = [
  {
    name: 'get_repository_status',
    description: 'Git Deploy\'s record for this repository (URL, branch, status, last error message, deploy times, watcher, permission settings, custom script) plus the last 10 commits and `git status` of the clone. Start here.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'get_activity_log',
    description: 'The repository\'s Activity log: the commands Git Deploy ran for clone, pull and deploy (git, docker compose, automatic permissions, custom script) and their output, newest at the end. Secrets are masked.',
    input_schema: {
      type: 'object',
      properties: { max_chars: { type: 'integer', minimum: 1000, maximum: 40000, description: 'How much of the end of the log to return (default 15000).' } },
      additionalProperties: false
    }
  },
  {
    name: 'list_containers',
    description: 'Containers of this repository\'s Compose project: ID, name, service, state and status text (for example "Restarting (1) 5 seconds ago").',
    input_schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'container_logs',
    description: 'The last lines of a container\'s own output (`docker logs --tail`). Use the container ID or name from list_containers. Secrets are masked.',
    input_schema: {
      type: 'object',
      properties: {
        container: { type: 'string', description: 'Container ID or name from list_containers.' },
        lines: { type: 'integer', minimum: 10, maximum: 500, description: 'Number of lines (default 150).' }
      },
      required: ['container'],
      additionalProperties: false
    }
  },
  {
    name: 'inspect_container',
    description: 'Debugging summary of `docker inspect` for one container: state and exit code, restart count, user, entrypoint/command, environment variable NAMES (no values), mounts, capabilities, read-only root, restart policy and health checks.',
    input_schema: {
      type: 'object',
      properties: { container: { type: 'string', description: 'Container ID or name from list_containers.' } },
      required: ['container'],
      additionalProperties: false
    }
  },
  {
    name: 'compose_config',
    description: 'The resolved Docker Compose configuration (`docker compose config`) for this repository: services, images, builds, users, volumes and bind mounts, ports, capabilities, healthchecks. Environment and build-arg values are replaced by [REDACTED]; names are kept.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'read_repo_file',
    description: 'Read a file that is tracked in the repository\'s Git clone (for example Dockerfile, docker-compose.yaml, package.json or a source file named in a stack trace). Path is relative to the repository root. .env files and untracked files are not readable. Large files are cut to the last part.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Relative path, for example "libs/config.js".' } },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    name: 'propose_action',
    description: 'Suggest one fix for the person to run. It is NOT executed: a button appears in the chat and the person decides and confirms it. Actions: "redeploy" (git pull + docker compose up --build, runs automatic permissions), "pull" (git pull only), "restart_container" / "start_container" (needs container), "set_file_owner" (sets the manual File owner UID:GID and Writable folders relative to the repository root, applied before each later deploy; needs owner and paths). Call it once per suggestion, after you have the evidence.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS },
        reason: { type: 'string', description: 'One sentence the person sees on the button: why this fixes the problem.' },
        container: { type: 'string', description: 'For restart_container / start_container: container ID or name.' },
        owner: { type: 'string', description: 'For set_file_owner: numeric UID:GID, for example "1000:1000".' },
        paths: { type: 'array', items: { type: 'string' }, description: 'For set_file_owner: folders relative to the repository root, for example ["crondns-data"].' }
      },
      required: ['action', 'reason'],
      additionalProperties: false
    }
  }
];

// services: { location, managedContainers, dockerOutput, exec, childEnv, credentialsPath }
function createAssistantTools(services) {
  const { location, managedContainers, dockerOutput, exec, childEnv, credentialsPath } = services;

  async function gitOutput(repo, args) {
    try {
      return (await exec('git', args, { cwd: location(repo), env: childEnv(), maxBuffer: 2 * 1024 * 1024 })).stdout;
    } catch (error) {
      return `git ${args[0]} failed: ${String(error.stderr || error.message).trim()}`;
    }
  }

  async function resolvedCompose(repo) {
    const { stdout } = await exec('docker', ['compose', 'config', '--format', 'json'], { cwd: location(repo), env: childEnv(), maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout);
  }

  // Secrets this repository is known to hold, for exact-value masking.
  async function redactorFor(repo) {
    const known = [];
    try {
      const file = path.join(location(repo), '.env');
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.size <= 65536) known.push(...secretValues(envPairs(fs.readFileSync(file, 'utf8'))));
    } catch { /* no .env */ }
    try {
      const credentials = JSON.parse(fs.readFileSync(credentialsPath(repo), 'utf8'));
      if (credentials && typeof credentials.token === 'string') known.push(credentials.token);
    } catch { /* no stored credentials */ }
    try {
      known.push(...secretValues(composeEnvPairs(await resolvedCompose(repo))));
    } catch { /* compose not readable */ }
    return createRedactor(known);
  }

  async function findContainer(repo, reference) {
    if (typeof reference !== 'string' || !reference.trim()) throw new Error('container is required');
    const wanted = reference.trim().replace(/^\//, '').toLowerCase();
    const containers = await managedContainers(repo);
    const matched = containers.filter(item => item.id.toLowerCase().startsWith(wanted) || (item.name || '').toLowerCase() === wanted || (item.service || '').toLowerCase() === wanted);
    if (matched.length !== 1) throw new Error(matched.length ? `"${reference}" matches several containers; use the ID` : `No container "${reference}" in this Compose project. Call list_containers.`);
    return matched[0];
  }

  // Returns { output, proposal? }. Throws Error for invalid input (sent back as is_error).
  async function runTool(repo, name, input, redact) {
    input = input && typeof input === 'object' ? input : {};
    if (name === 'get_repository_status') {
      const record = {
        url: repo.url, branch: repo.branch, status: repo.status, message: repo.message || '', watching: !!repo.watching,
        lastDeployed: repo.lastDeployed, lastPulled: repo.lastPulled, lastChecked: repo.lastChecked, deployedCommit: repo.commit,
        cloneFailed: !!repo.cloneFailed, autoPermissions: repo.autoPermissions !== false,
        manualFileOwner: repo.fileOwner || '(none)', manualWritableFolders: repo.fileOwnerPaths || [], customScript: repo.script || '(none)'
      };
      const log = await gitOutput(repo, ['log', '-10', '--format=%h %ad %s', '--date=short']);
      const status = await gitOutput(repo, ['status', '--short', '--branch']);
      return { output: `${JSON.stringify(record, null, 2)}\n\nRecent commits:\n${log}\nWorking tree:\n${status}` };
    }
    if (name === 'get_activity_log') {
      const limit = Number.isInteger(input.max_chars) ? Math.min(Math.max(input.max_chars, 1000), 40000) : 15000;
      return { output: tail(repo.log || '(empty)', limit) };
    }
    if (name === 'list_containers') {
      const containers = await managedContainers(repo);
      return { output: containers.length ? JSON.stringify(containers, null, 2) : 'No containers exist for this Compose project (never deployed, or removed).' };
    }
    if (name === 'container_logs') {
      const container = await findContainer(repo, input.container);
      const lines = Number.isInteger(input.lines) ? Math.min(Math.max(input.lines, 10), 500) : 150;
      const { stdout, stderr } = await exec('docker', ['logs', '--tail', String(lines), container.id], { cwd: location(repo), env: childEnv(), maxBuffer: 4 * 1024 * 1024 });
      const text = `${stdout || ''}${stderr || ''}`;
      return { output: `${container.name} (${container.status}):\n${text || '(no output)'}` };
    }
    if (name === 'inspect_container') {
      const container = await findContainer(repo, input.container);
      const data = JSON.parse(await dockerOutput(repo, ['inspect', container.id]));
      if (!Array.isArray(data) || data.length !== 1) throw new Error('Docker returned invalid inspection data');
      return { output: JSON.stringify(summarizeInspect(data[0]), null, 2) };
    }
    if (name === 'compose_config') {
      return { output: JSON.stringify(scrubCompose(await resolvedCompose(repo)), null, 2) };
    }
    if (name === 'read_repo_file') {
      const rel = typeof input.path === 'string' ? input.path.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
      if (!rel || rel.startsWith('/') || rel.split('/').some(part => part === '..' || part === '') || /^[A-Za-z]:/.test(rel)) throw new Error('path must be relative to the repository root, without ".."');
      if (rel.split('/')[0].toLowerCase() === '.git') throw new Error('Git metadata is not readable');
      if (/(^|\/)\.env(\.|$)/i.test(rel) || /\.(pem|key|p12|pfx)$/i.test(rel)) throw new Error('Environment and key files are not readable');
      const tracked = (await gitOutput(repo, ['ls-files', '--full-name', '--', rel])).split(/\r?\n/).filter(Boolean);
      if (!tracked.includes(rel)) throw new Error(`${rel} is not a tracked file in the repository`);
      // The deployed project may be able to write into its own clone (a `.:/app` bind mount), so a
      // tracked folder could have been swapped for a symlink pointing at Git Deploy's data. Refuse
      // any symlink on the way, check the real path stays inside the clone, and read through a
      // descriptor opened with O_NOFOLLOW so the file cannot be swapped between check and read.
      const root = fs.realpathSync(location(repo));
      let current = root;
      for (const part of rel.split('/')) {
        current = path.join(current, part);
        if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`${rel} passes through a symlink`);
      }
      if (!fs.realpathSync(current).startsWith(root + path.sep)) throw new Error(`${rel} is outside the repository`);
      const descriptor = fs.openSync(current, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      let text;
      try {
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile()) throw new Error(`${rel} is not a regular file`);
        if (stat.size > 512 * 1024) throw new Error(`${rel} is larger than 512 KiB`);
        text = fs.readFileSync(descriptor, 'utf8');
      } finally {
        fs.closeSync(descriptor);
      }
      if (text.includes('\u0000')) throw new Error(`${rel} is a binary file`);
      return { output: tail(text, 30000) };
    }
    if (name === 'propose_action') {
      if (!ACTIONS.includes(input.action)) throw new Error(`action must be one of ${ACTIONS.join(', ')}`);
      const reason = typeof input.reason === 'string' ? redact(input.reason.trim()).slice(0, 300) : '';
      if (!reason) throw new Error('reason is required');
      const proposal = { action: input.action, reason };
      if (input.action === 'restart_container' || input.action === 'start_container') {
        const container = await findContainer(repo, input.container);
        Object.assign(proposal, { containerId: container.id, containerName: container.name || container.id });
      }
      if (input.action === 'set_file_owner') {
        const paths = Array.isArray(input.paths) ? input.paths.map(item => String(item).trim().replace(/^\.\//, '').replace(/\/+$/, '')) : [];
        if (!validOwner(input.owner || '') || !input.owner) throw new Error('owner must be numeric UID:GID, for example 1000:1000');
        if (!paths.length || !validOwnerPaths(paths)) throw new Error('paths must be folders relative to the repository root (no "..", not .git)');
        Object.assign(proposal, { owner: input.owner, paths });
      }
      return { output: 'Shown to the person as a button. It has NOT run; they decide. Do not claim it ran.', proposal };
    }
    throw new Error(`Unknown tool ${name}`);
  }

  return { runTool, redactorFor, definitions: TOOL_DEFINITIONS };
}

module.exports = { createAssistantTools, createRedactor, envPairs, secretValues, scrubCompose, summarizeInspect, tail, TOOL_DEFINITIONS, ACTIONS, SECRET_NAME };
