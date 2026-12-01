'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAssistant } = require('../lib/assistant');
const { createAssistantRoutes } = require('../lib/assistant-routes');
const { createRedactor, envPairs, secretValues, scrubCompose, summarizeInspect } = require('../lib/assistant-tools');
const { childEnv } = require('../lib/repositories');

const CONTAINER = { id: 'abc123def4567890', name: 'crondns', service: 'crondns', state: 'restarting', status: 'Restarting (1) 3 seconds ago' };
const COMPOSE = { name: 'crondns', services: { crondns: { image: 'crondns:latest', environment: { DATA_DIR: '/data', SESSION_SECRET: 'compose-session-secret-value' }, cap_drop: ['ALL'] } } };

// A clone folder with a .env and fake git/docker commands, so no real Git, Docker or API is used.
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-deploy-assistant-'));
  fs.writeFileSync(path.join(dir, '.env'), 'HOST_PORT=3015\nENCRYPTION_KEY="9f8e7d6c5b4a39281706f5e4d3c2b1a0"\nNODE_ENV=production\n');
  fs.mkdirSync(path.join(dir, 'libs'));
  fs.writeFileSync(path.join(dir, 'libs', 'config.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'untracked\n');
  const repo = { id: '11111111-2222-3333-4444-555555555555', url: 'https://example.com/crondns.git', branch: 'main', status: 'deployed', message: '',
    log: 'Automatic permissions: could not change ownership in crondns\nkey 9f8e7d6c5b4a39281706f5e4d3c2b1a0 used\n' };
  const calls = [];
  async function exec(program, args) {
    calls.push([program, ...args]);
    if (program === 'git' && args[0] === 'ls-files') return { stdout: ['libs/config.js', '.env.example', 'docker-compose.yaml'].filter(file => args.includes(file)).join('\n'), stderr: '' };
    if (program === 'git') return { stdout: 'c353749 2026-11-27 port fix\n', stderr: '' };
    if (program === 'docker' && args[0] === 'compose' && args[1] === 'config') return { stdout: JSON.stringify(COMPOSE), stderr: '' };
    if (program === 'docker' && args[0] === 'logs') return { stdout: '', stderr: "Error: EACCES: permission denied, open '/data/secrets.json'\nSESSION_SECRET=compose-session-secret-value\n" };
    throw new Error(`unexpected command ${program} ${args.join(' ')}`);
  }
  const services = {
    location: () => dir,
    managedContainers: async () => [CONTAINER],
    dockerOutput: async () => JSON.stringify([{ Name: '/crondns', Config: { Image: 'crondns:latest', User: 'node', Env: ['SESSION_SECRET=x', 'DATA_DIR=/data'] }, HostConfig: { CapDrop: ['ALL'] }, State: { Status: 'restarting', ExitCode: 1 }, RestartCount: 7, Mounts: [] }]),
    exec,
    childEnv: () => ({}),
    credentialsPath: () => path.join(dir, 'missing-credentials.json')
  };
  return { dir, repo, services, calls, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// Fake Anthropic client: returns the scripted responses in order and records each request.
function fakeClient(responses) {
  const requests = [];
  return {
    requests,
    beta: { messages: { create: async params => {
      requests.push(JSON.parse(JSON.stringify(params)));
      const next = responses.shift();
      if (next instanceof Error) throw next;
      if (!next) throw new Error('no scripted response left');
      return next;
    } } }
  };
}

async function idle(assistant, id, sessionHash, repoId) {
  for (let i = 0; i < 200; i++) {
    const view = assistant.get(id, sessionHash, repoId);
    if (!view.running) return view;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('turn did not finish');
}

test('redaction masks secret-looking values but keeps ordinary settings readable', () => {
  const pairs = envPairs('NODE_ENV=production\nDATA_DIR=/data\nAPI_KEY=abcdef123\nRANDOM_ID="Zx9fQ2mL8pR4tY7w"\n# COMMENT=x\nPORT=3015');
  assert.deepEqual(pairs.map(([name]) => name), ['NODE_ENV', 'DATA_DIR', 'API_KEY', 'RANDOM_ID', 'PORT']);
  const redact = createRedactor(secretValues(pairs));
  const output = redact('env production /data 3015 abcdef123 Zx9fQ2mL8pR4tY7w SESSION_SECRET=foo "password": "hunter2" Authorization: Bearer abcdefghijk123\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----');
  assert.match(output, /env production \/data 3015 \[REDACTED\] \[REDACTED\]/);
  assert.match(output, /SESSION_SECRET=\[REDACTED\]/);
  assert.match(output, /"password": \[REDACTED\]/);
  assert.ok(!output.includes('abcdefghijk123'), 'bearer token is masked');
  assert.ok(!output.includes('AAAA') && !output.includes('hunter2') && !output.includes('foo'));
});

test('compose and inspect summaries never carry environment values', () => {
  const scrubbed = scrubCompose(COMPOSE);
  assert.deepEqual(scrubbed.services.crondns.environment, { DATA_DIR: '[REDACTED]', SESSION_SECRET: '[REDACTED]' });
  assert.deepEqual(scrubbed.services.crondns.cap_drop, ['ALL']);
  assert.equal(COMPOSE.services.crondns.environment.DATA_DIR, '/data', 'input is not modified');
  const summary = summarizeInspect({ Config: { Env: ['SESSION_SECRET=x', 'A=b'] }, HostConfig: {}, State: {} });
  assert.deepEqual(summary.EnvNames, ['SESSION_SECRET', 'A']);
  assert.ok(!JSON.stringify(summary).includes('SESSION_SECRET=x'));
});

test('a turn runs read-only tools, masks secrets in what Claude sees and returns proposals', async () => {
  const { repo, services, calls, cleanup } = setup();
  try {
    const client = fakeClient([
      { stop_reason: 'tool_use', content: [
        { type: 'text', text: 'Let me look.' },
        { type: 'tool_use', id: 't1', name: 'get_activity_log', input: {} },
        { type: 'tool_use', id: 't2', name: 'container_logs', input: { container: 'crondns' } },
        { type: 'tool_use', id: 't3', name: 'read_repo_file', input: { path: '.env' } }
      ] },
      { stop_reason: 'tool_use', content: [
        { type: 'tool_use', id: 't4', name: 'propose_action', input: { action: 'set_file_owner', reason: 'The app runs as uid 1000.', owner: '1000:1000', paths: ['crondns-data/'] } },
        { type: 'tool_use', id: 't5', name: 'propose_action', input: { action: 'restart_container', reason: 'Restart after fixing.', container: 'abc123' } }
      ] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'The data folder is owned by root.' }] }
    ]);
    const assistant = createAssistant({ repos: [repo], client, model: 'claude-opus-5-5', effort: 'high', services });
    const started = assistant.send({ repo, sessionHash: 's1', message: 'Why does it restart?' });
    assert.equal(started.running, true);
    const view = await idle(assistant, started.id, 's1', repo.id);
    assert.equal(view.error, '');
    const reply = view.transcript[1];
    assert.equal(reply.text, 'Let me look.\n\nThe data folder is owned by root.');
    assert.deepEqual(reply.proposals.map(({ id, ...rest }) => rest), [
      { action: 'set_file_owner', reason: 'The app runs as uid 1000.', owner: '1000:1000', paths: ['crondns-data'] },
      { action: 'restart_container', reason: 'Restart after fixing.', containerId: CONTAINER.id, containerName: 'crondns' }
    ]);
    assert.equal(reply.steps.length, 5);

    // Request shape: model, effort, fallbacks, tools; history only grows.
    const [first, second, third] = client.requests;
    assert.equal(first.model, 'claude-opus-5-5');
    assert.deepEqual(first.output_config, { effort: 'high' });
    assert.equal(first.fallbacks, 'default');
    assert.deepEqual(first.betas, ['server-side-fallback-2026-07-01']);
    assert.ok(first.tools.some(tool => tool.name === 'propose_action'));
    assert.match(first.messages[0].content, /Why does it restart\?/);
    assert.deepEqual(second.messages.slice(0, 1), first.messages);
    assert.deepEqual(third.messages.slice(0, 3), second.messages);

    // All tool results of one turn travel in one user message; secrets never reach Claude.
    const results = second.messages[2].content;
    assert.deepEqual(results.map(item => item.tool_use_id), ['t1', 't2', 't3']);
    const sent = JSON.stringify(client.requests);
    assert.ok(!sent.includes('9f8e7d6c5b4a39281706f5e4d3c2b1a0'), 'ENCRYPTION_KEY from .env is masked');
    assert.ok(!sent.includes('compose-session-secret-value'), 'compose environment secret is masked');
    assert.match(results[1].content, /EACCES/);
    assert.equal(results[2].is_error, true);
    assert.match(results[2].content, /not readable/);

    // Nothing was changed: only read commands ran.
    for (const call of calls) assert.ok(!['up', 'restart', 'run', 'pull', 'chown'].some(word => call.includes(word)), call.join(' '));
  } finally {
    cleanup();
  }
});

test('read_repo_file only reads tracked files inside the clone', async () => {
  const { repo, services, cleanup } = setup();
  try {
    const client = fakeClient([
      { stop_reason: 'tool_use', content: [
        { type: 'tool_use', id: 'a', name: 'read_repo_file', input: { path: 'libs/config.js' } },
        { type: 'tool_use', id: 'b', name: 'read_repo_file', input: { path: '../../etc/passwd' } },
        { type: 'tool_use', id: 'c', name: 'read_repo_file', input: { path: 'notes.txt' } },
        { type: 'tool_use', id: 'd', name: 'read_repo_file', input: { path: '.git/config' } },
        { type: 'tool_use', id: 'e', name: 'propose_action', input: { action: 'set_file_owner', reason: 'x', owner: 'node', paths: ['data'] } },
        { type: 'tool_use', id: 'f', name: 'propose_action', input: { action: 'set_file_owner', reason: 'x', owner: '1000:1000', paths: ['../outside'] } },
        { type: 'tool_use', id: 'g', name: 'propose_action', input: { action: 'delete_everything', reason: 'x' } },
        { type: 'tool_use', id: 'h', name: 'run_shell', input: { command: 'rm -rf /' } }
      ] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }
    ]);
    const assistant = createAssistant({ repos: [repo], client, services });
    const started = assistant.send({ repo, sessionHash: 's1', message: 'check' });
    const view = await idle(assistant, started.id, 's1', repo.id);
    assert.deepEqual(view.transcript[1].proposals, []);
    const results = client.requests[1].messages[2].content;
    assert.equal(results[0].is_error, undefined);
    assert.match(results[0].content, /module\.exports/);
    for (const item of results.slice(1)) assert.equal(item.is_error, true, item.content);
    assert.match(results[2].content, /not a tracked file/);
    assert.match(results[7].content, /Unknown tool/);
  } finally {
    cleanup();
  }
});

test('conversations belong to one session and repository; API errors roll the history back', async () => {
  const { repo, services, cleanup } = setup();
  try {
    const limited = Object.assign(new Error('rate limited'), { status: 429 });
    const client = fakeClient([limited, { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }]);
    const assistant = createAssistant({ repos: [repo], client, services });
    const started = assistant.send({ repo, sessionHash: 's1', message: 'first' });
    const failed = await idle(assistant, started.id, 's1', repo.id);
    assert.match(failed.error, /429/);
    assert.equal(assistant.get(started.id, 'other-session', repo.id), null);
    assert.equal(assistant.get(started.id, 's1', '99999999-2222-3333-4444-555555555555'), null);
    assert.throws(() => assistant.send({ repo, sessionHash: 'other-session', conversationId: started.id, message: 'hi' }), error => error.status === 404);
    assistant.send({ repo, sessionHash: 's1', conversationId: started.id, message: 'again' });
    const view = await idle(assistant, started.id, 's1', repo.id);
    assert.equal(view.error, '');
    // The failed question was dropped from the API history; the retry starts clean.
    assert.equal(client.requests[1].messages.length, 1);
    // …and, being the first message again, it carries the repository context.
    assert.match(client.requests[1].messages[0].content, /^Repository: https:\/\/example\.com\/crondns\.git[\s\S]*Operator's question:\nagain$/);
    assert.throws(() => assistant.send({ repo, sessionHash: 's1', message: '' }), error => error.status === 400);
    const disabled = createAssistant({ repos: [repo], services });
    assert.equal(disabled.enabled(), false);
    assert.throws(() => disabled.send({ repo, sessionHash: 's1', message: 'hi' }), error => error.status === 503);
  } finally {
    cleanup();
  }
});

test('starting a conversation needs action authorization; follow-ups do not', async () => {
  const repo = { id: '11111111-2222-3333-4444-555555555555' };
  const sent = [];
  const authorized = [];
  const assistant = {
    enabled: () => true, model: () => 'claude-opus-5-5',
    send: input => ({ id: '22222222-2222-3333-4444-555555555555', running: true, transcript: [], input }),
    get: () => null
  };
  let allow = false;
  const auth = { authorizeAction: (res, currentSession, sessionHash, code) => { authorized.push(code); if (!allow) res.denied = true; return allow; } };
  const send = (res, status, data) => sent.push({ status, data });
  let payload;
  const route = createAssistantRoutes({ repos: [repo], assistant, auth, send, body: async () => payload });
  const ctx = { currentSession: {}, sessionHash: 'h' };
  await route({ method: 'GET' }, {}, '/api/assistant', ctx);
  assert.deepEqual(sent.pop(), { status: 200, data: { enabled: true, model: 'claude-opus-5-5' } });
  payload = { message: 'hi', authCode: true };
  await route({ method: 'POST' }, {}, `/api/repos/${repo.id}/assistant`, ctx);
  assert.equal(sent.length, 0, 'denied by authorizeAction');
  allow = true;
  await route({ method: 'POST' }, {}, `/api/repos/${repo.id}/assistant`, ctx);
  assert.equal(sent.pop().status, 202);
  allow = false;
  authorized.length = 0;
  payload = { message: 'more', conversationId: '22222222-2222-3333-4444-555555555555' };
  await route({ method: 'POST' }, {}, `/api/repos/${repo.id}/assistant`, ctx);
  assert.equal(sent.pop().status, 202);
  assert.deepEqual(authorized, [], 'follow-up does not re-authorize');
  payload = { message: 'x', conversationId: '../../etc' };
  await route({ method: 'POST' }, {}, `/api/repos/${repo.id}/assistant`, ctx);
  assert.equal(sent.pop().status, 400);
  await route({ method: 'GET' }, {}, `/api/repos/${repo.id}/assistant/`, ctx);
  assert.equal(sent.pop().status, 404);
});

test('child processes never inherit the Anthropic API key or the deploy token', () => {
  const saved = { ...process.env };
  try {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    process.env.ANTHROPIC_AUTH_TOKEN = 'tok';
    process.env.DEPLOY_TOKEN = 'deploy-token-value';
    const env = childEnv();
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(env.DEPLOY_TOKEN, undefined);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('redaction covers short secret names, URL passwords, flags and labels without over-matching', () => {
  const redact = createRedactor(secretValues(envPairs('DB_PASS=hunter2x\nAPP_KEY=base64:Zm9vYmFyYmF6cXV4MTIz/abc=\nDATABASE_URL=postgres://app:s3cretpw@db:5432/app\nPASSENGER_HOME=/srv/app\nMONKEY=banana12345')));
  const output = redact('hunter2x base64:Zm9vYmFyYmF6cXV4MTIz/abc= postgres://app:s3cretpw@db/app redis://u:zz9999zz@r/0 mysqladmin --password secretx ["--password","abc123"] JWT_KEY=xyz PASSENGER_HOME=/srv/app MONKEY=banana12345 keyboard=us');
  for (const secret of ['hunter2x', 'Zm9vYmFy', 's3cretpw', 'zz9999zz', 'secretx', 'abc123', 'xyz']) assert.ok(!output.includes(secret), secret);
  for (const plain of ['PASSENGER_HOME=/srv/app', 'MONKEY=banana12345', 'keyboard=us', 'postgres://app:[REDACTED]@db/app']) assert.ok(output.includes(plain), plain);
  const scrubbed = scrubCompose({ services: { a: { labels: { 'traefik.http.middlewares.x.basicauth.users': 'u:$apr1$h', 'com.example': 'ok' } } }, configs: { c: { content: 'pw' } } });
  assert.deepEqual(scrubbed.services.a.labels, { 'traefik.http.middlewares.x.basicauth.users': '[REDACTED]', 'com.example': 'ok' });
  assert.equal(scrubbed.configs.c.content, '[REDACTED]');
});

test('read_repo_file refuses a tracked path whose folder was swapped for a symlink', async t => {
  const { dir, repo, services, cleanup } = setup();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'git-deploy-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'config.js'), 'TOP SECRET OUTSIDE\n');
    fs.rmSync(path.join(dir, 'libs'), { recursive: true });
    try {
      fs.symlinkSync(outside, path.join(dir, 'libs'), 'dir');
    } catch {
      t.skip('creating symlinks needs extra rights on this system');
      return;
    }
    const client = fakeClient([
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'a', name: 'read_repo_file', input: { path: 'libs/config.js' } }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }
    ]);
    const assistant = createAssistant({ repos: [repo], client, services });
    const started = assistant.send({ repo, sessionHash: 's1', message: 'read it' });
    await idle(assistant, started.id, 's1', repo.id);
    const result = client.requests[1].messages[2].content[0];
    assert.equal(result.is_error, true);
    assert.match(result.content, /symlink/);
    assert.ok(!JSON.stringify(client.requests).includes('TOP SECRET OUTSIDE'));
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    cleanup();
  }
});

test('an answer cut off inside a tool call leaves a valid history for the next question', async () => {
  const { repo, services, cleanup } = setup();
  try {
    const client = fakeClient([
      { stop_reason: 'max_tokens', content: [{ type: 'text', text: 'Checking' }, { type: 'tool_use', id: 'cut', name: 'list_containers', input: {} }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }
    ]);
    const assistant = createAssistant({ repos: [repo], client, services });
    const started = assistant.send({ repo, sessionHash: 's1', message: 'first' });
    const view = await idle(assistant, started.id, 's1', repo.id);
    assert.match(view.transcript[1].text, /cut off/);
    assistant.send({ repo, sessionHash: 's1', conversationId: started.id, message: 'continue' });
    await idle(assistant, started.id, 's1', repo.id);
    const history = client.requests[1].messages;
    // assistant(tool_use) is followed by its tool_result before the new question.
    assert.equal(history[1].role, 'assistant');
    assert.deepEqual(history[2].content.map(item => [item.tool_use_id, item.is_error]), [['cut', true]]);
    assert.equal(history[3].content, 'continue');
  } finally {
    cleanup();
  }
});

test('the route answers unknown assistant paths and checks the message before spending a code', async () => {
  const repo = { id: '11111111-2222-3333-4444-555555555555' };
  const sent = [];
  let authorizeCalls = 0;
  const route = createAssistantRoutes({
    repos: [repo],
    assistant: { enabled: () => true, model: () => 'm', send: () => ({}), get: () => null },
    auth: { authorizeAction: () => { authorizeCalls++; return true; } },
    send: (res, status, data) => sent.push({ status, data }),
    body: async () => ({ message: '   ', authCode: true })
  });
  const ctx = { currentSession: {}, sessionHash: 'h' };
  await route({ method: 'GET' }, {}, `/api/repos/${repo.id}/assistant/not-a-uuid`, ctx);
  assert.equal(sent.pop().status, 404);
  await route({ method: 'POST' }, {}, `/api/repos/${repo.id}/assistant`, ctx);
  assert.equal(sent.pop().status, 400);
  assert.equal(authorizeCalls, 0);
});
