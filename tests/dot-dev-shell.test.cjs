const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { DotDevShell, DotDevShellController, shellInput } = require('../dist/mcp/dot-dev-shell.js');

const config = {
  NYX_DEPLOYMENT_MODE: 'public',
  NYX_DOT_DEV_SHELL_ENABLED: 'true',
  HEROKU_APP_NAME: 'dev-nest-nyx',
  NYX_DOT_DEV_SHELL_OWNER: 'oauth:dev-test-owner',
  NYX_DOT_DEV_SHELL_TOKEN: 'a'.repeat(64),
  NYX_DOT_WORKER_TOKEN: 'b'.repeat(64),
};

function inDev(check) {
  const prior = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  try {
    check(new DotDevShell());
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('Dev shell is off on Pro and does not share the hostname token', () => inDev(shell => {
  assert.equal(shell.enabled(), true);
  process.env.HEROKU_APP_NAME = 'nest-nyx-pro';
  assert.equal(shell.enabled(), false);
  assert.throws(() => shell.authorizeWorker('Bearer ' + config.NYX_DOT_DEV_SHELL_TOKEN));
  process.env.HEROKU_APP_NAME = config.HEROKU_APP_NAME;
  process.env.NYX_DOT_WORKER_TOKEN = config.NYX_DOT_DEV_SHELL_TOKEN;
  assert.equal(shell.enabled(), false);
}));

test('Only the configured OAuth owner can submit and view output; worker token is separate', () => inDev(shell => {
  const controller = new DotDevShellController(shell);
  const input = { requestId: randomUUID(), command: 'printf hello' };
  const id = input.requestId;
  assert.throws(() => shell.submit('oauth:other', input));
  assert.throws(() => controller.claim());
  assert.throws(() => controller.claim('Bearer ' + config.NYX_DOT_WORKER_TOKEN));
  assert.equal(shell.submit(config.NYX_DOT_DEV_SHELL_OWNER, input).status, 'pending');
  assert.deepEqual(controller.claim('Bearer ' + config.NYX_DOT_DEV_SHELL_TOKEN), { job: { id, command: input.command } });
  assert.throws(() => shell.status('oauth:other', id));
}));

test('A request is claimed once, repeat submit is idempotent and receipt size is bounded', () => inDev(shell => {
  const owner = config.NYX_DOT_DEV_SHELL_OWNER;
  const input = { requestId: randomUUID(), command: 'printf hello' };
  const id = input.requestId;
  shell.submit(owner, input);
  assert.throws(() => shell.complete({ id, exitCode: 0, stdout: '', stderr: '', truncated: false }));
  assert.equal(shell.claim().job.id, id);
  assert.deepEqual(shell.claim(), { job: null });
  assert.equal(shell.submit(owner, input).status, 'running');
  assert.throws(() => shell.submit(owner, { ...input, command: 'false' }), /CONFLICT/);
  assert.throws(() => shell.submit(owner, { ...input, requestId: randomUUID() }), /BUSY/);
  assert.throws(() => shell.complete({ id, exitCode: 0, stdout: 'x'.repeat(8193), stderr: '', truncated: false }));
  const r = { id, exitCode: 3, stdout: 'hello', stderr: 'error', truncated: false };
  assert.deepEqual(shell.complete(r), { accepted: true });
  assert.deepEqual(shell.complete(r), { accepted: true });
  assert.throws(() => shell.complete({ ...r, exitCode: 0 }));
  assert.deepEqual(shell.status(owner, id), { ...r, status: 'complete' });
  assert.equal(shellInput.safeParse({ ...input, command: '\0' }).success, false);
}));
