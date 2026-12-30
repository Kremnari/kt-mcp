const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../src/config');
const { createDocsMirror } = require('../src/kg/docsMirror');
const { isLoopbackRedirect } = require('../src/auth/oauth');
const { trimArgs } = require('../src/requestLog');
const { oid } = require('../src/errors');

const baseEnv = { MONGODB_URI: 'mongodb://x', PUBLIC_BASE_URL: 'https://mcp.example.com/' };

test('config: defaults, trailing slash, request log off when empty', () => {
  const c = loadConfig({ ...baseEnv, REQUEST_LOG_COLLECTION: '' });
  assert.equal(c.publicBaseUrl, 'https://mcp.example.com');
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.mcpPath, '/mcp');
  assert.equal(c.requestLogCollection, '');
  assert.equal(c.vapid, null);
  assert.equal(c.db.kg, 'kt_mcp');
});

test('config: rejects nested MCP_PATH and missing required values', () => {
  assert.throws(() => loadConfig({ ...baseEnv, MCP_PATH: '/a/b' }));
  assert.throws(() => loadConfig({ PUBLIC_BASE_URL: 'https://x' }));
  assert.throws(() => loadConfig({ MONGODB_URI: 'mongodb://x' }));
});

test('oid rejects traversal and query strings', () => {
  for (const bad of ['../../private', 'x?y=1', '', 'zzzzzzzzzzzzzzzzzzzzzzzz', 42]) assert.throws(() => oid(bad));
  assert.equal(oid('0123456789abcdef01234567').toString(), '0123456789abcdef01234567');
});

test('docs mirror: confines filenames and writes under plans/specs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ktmcp-'));
  const m = createDocsMirror({ root, label: 'docs' });
  for (const bad of ['../x.md', 'a/b.md', 'x.txt', '..md/..', '/etc/passwd.md', 'a\\b.md']) {
    assert.throws(() => m.mirrorPath('Plan', bad), /invalid filename/, bad);
  }
  assert.equal(m.mirrorPath('Plan', '2026-01-01-x.md'), 'docs/plans/2026-01-01-x.md');
  assert.equal(m.mirrorPath('Concept', 'x.md'), null);
  await m.write('Spec', 's.md', 'one', { overwrite: false });
  await assert.rejects(m.write('Spec', 's.md', 'two', { overwrite: false }), /EEXIST/);
  await m.write('Spec', 's.md', 'two', { overwrite: true });
  assert.equal(fs.readFileSync(path.join(root, 'specs', 's.md'), 'utf8'), 'two');
});

test('docs mirror disabled: filename rejected, writes are no-ops', async () => {
  const m = createDocsMirror({ root: '', label: 'docs' });
  assert.equal(m.enabled, false);
  assert.throws(() => m.mirrorPath('Plan', 'x.md'), /not enabled/);
  assert.equal(await m.write('Plan', 'x.md', 'c', { overwrite: true }), null);
});

test('loopback redirect rule', () => {
  assert.ok(isLoopbackRedirect('http://localhost:5555/callback'));
  assert.ok(isLoopbackRedirect('http://127.0.0.1/callback'));
  assert.ok(!isLoopbackRedirect('https://localhost/callback'));
  assert.ok(!isLoopbackRedirect('http://localhost.evil.com/callback'));
  assert.ok(!isLoopbackRedirect('http://localhost/other'));
});

test('request log trims long arguments', () => {
  assert.equal(trimArgs({ a: 1 }), '{"a":1}');
  assert.match(trimArgs({ a: 'x'.repeat(5000) }), /…\(\d+ chars\)$/);
});
