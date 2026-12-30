// End-to-end tests against a real MongoDB: set TEST_MONGODB_URI (a throwaway database
// is created and dropped). Skipped when it isn't set.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { MongoClient, ObjectId } = require('mongodb');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { loadConfig } = require('../src/config');
const { createApp, buildServices } = require('../src/app');

const uri = process.env.TEST_MONGODB_URI;

// Drop collection by collection, since a least-privilege user may not hold dropDatabase.
async function dropTestDb(db) {
  try { await db.dropDatabase(); return; } catch { /* fall through */ }
  for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray()) {
    await db.collection(name).drop().catch(() => {});
  }
}
const dbName = `kt_mcp_test_${crypto.randomBytes(4).toString('hex')}`;

test('integration', { skip: !uri && 'TEST_MONGODB_URI not set' }, async t => {
  const mongo = new MongoClient(uri);
  await mongo.connect();
  const docsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ktmcp-docs-'));
  const server = await new Promise(resolve => {
    const s = require('http').createServer();
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const config = loadConfig({
    MONGODB_URI: uri, MONGODB_DB: dbName, PUBLIC_BASE_URL: base, MCP_PATH: '/mcp_pm',
    REQUEST_LOG_COLLECTION: 'mcp_requests', DOCS_ROOT: docsRoot,
  });
  const services = buildServices({ config, mongo });
  await services.store.ensureIndexes();
  await services.requestLog.ready;
  server.on('request', createApp({ config, services }));
  const db = mongo.db(dbName);

  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await dropTestDb(db);
    await mongo.close();
  });

  async function connect(token) {
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp_pm`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    return client;
  }
  const call = async (client, name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { ...r, data: r.isError ? null : JSON.parse(r.content[0].text), text: r.content[0].text };
  };

  const { token: agentA } = await services.store.addStaticToken({ name: 'agent-a' });

  await t.test('unauthenticated requests get 401 with resource metadata pointer', async () => {
    const r = await fetch(`${base}/mcp_pm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /oauth-protected-resource\/mcp_pm/);
    const bad = await fetch(`${base}/mcp_pm`, { method: 'POST', headers: { Authorization: 'Bearer nope' } });
    assert.equal(bad.status, 401);
  });

  await t.test('only MCP, OAuth and health routes exist', async () => {
    for (const p of ['/pm_tool/tasks', '/kg/nodes', '/private/mma/dbs']) {
      assert.equal((await fetch(`${base}${p}`)).status, 404, p);
    }
    const get = await fetch(`${base}/mcp_pm`, { headers: { Authorization: `Bearer ${agentA}` } });
    assert.equal(get.status, 405);
  });

  await t.test('CORS only for allowed origins on MCP/OAuth routes', async () => {
    const ok = await fetch(`${base}/mcp_pm`, { method: 'OPTIONS', headers: { Origin: 'https://claude.ai' } });
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://claude.ai');
    const evil = await fetch(`${base}/mcp_pm`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    assert.equal(evil.headers.get('access-control-allow-origin'), null);
    const other = await fetch(`${base}/healthz`, { method: 'OPTIONS', headers: { Origin: 'https://claude.ai' } });
    assert.equal(other.headers.get('access-control-allow-origin'), null);
  });

  await t.test('tools work, writes are stamped with the principal, requests logged', async () => {
    const a = await connect(agentA);
    const names = (await a.listTools()).tools.map(x => x.name);
    assert.ok(names.includes('kg_create_node') && names.includes('pm_get_summary') && names.includes('whoami'));
    assert.ok(!names.some(n => n.startsWith('claude_') || n === 'record_usage_snapshot'));
    assert.ok(!names.includes('notify_user'), 'notify_user hidden without VAPID');

    assert.equal((await call(a, 'whoami')).data.name, 'agent-a');

    const proj = await call(a, 'pm_create_project', { title: 'P' });
    const task = await call(a, 'pm_create_task', { title: 'T', urgency: 'this-week', project: proj.data.id });
    const { item } = (await call(a, 'pm_get_task', { id: task.data.id })).data;
    assert.equal(item.createdBy, 'agent-a');

    const { token: agentB } = await services.store.addStaticToken({ name: 'agent-b' });
    const b = await connect(agentB);
    await call(b, 'pm_update_task', { id: task.data.id, status: 'in-progress' });
    const updated = await db.collection('tasks').findOne({ _id: new ObjectId(task.data.id) });
    assert.equal(updated.updatedBy, 'agent-b');
    assert.equal(updated.createdBy, 'agent-a');

    const summary = (await call(a, 'pm_get_summary')).data;
    assert.equal(summary.nextAction._id, task.data.id);

    // Path traversal through an ID is rejected at the schema.
    const trav = await call(a, 'pm_get_task', { id: '../../private/mma/dbs' });
    assert.ok(trav.isError);

    await new Promise(r => setTimeout(r, 100));
    const logs = await db.collection('mcp_requests').find({}).toArray();
    assert.ok(logs.some(l => l.principal === 'agent-b' && l.tool === 'pm_update_task' && l.ok));
    assert.ok(logs.some(l => l.principal === 'agent-a' && l.tool === 'pm_create_project'));
    await a.close(); await b.close();
  });

  await t.test('knowledge graph: supersede, head resolution, mirror, converse attribution', async () => {
    const a = await connect(agentA);
    const v1 = await call(a, 'kg_create_node', { type: 'Plan', title: 'Plan', content: 'v1', filename: 'p.md' });
    assert.ok(!v1.isError, v1.text);
    const container = await call(a, 'kg_create_node', { type: 'Project', title: 'Proj', content: '' });
    await call(a, 'kg_create_edge', { from: v1.data.id, to: container.data.id, edgeType: 'BELONGS_TO' });
    const v2 = await call(a, 'kg_create_node', { type: 'Plan', title: 'Plan', content: 'v2', filename: 'p.md', supersedes: v1.data.id });
    assert.equal(fs.readFileSync(path.join(docsRoot, 'plans', 'p.md'), 'utf8'), 'v2');

    const viaOld = (await call(a, 'kg_get_node', { id: v1.data.id })).data;
    assert.equal(viaOld.item._id, v2.data.id);
    assert.equal(viaOld.outgoingLinks.BELONGS_TO[0]._id, container.data.id, 'edges migrated to head');

    await call(a, 'kg_update_node', { id: v2.data.id, contentEdit: 'v3', converseAppend: { src: 'note', message: 'hi' } });
    const node = await db.collection('kg_nodes').findOne({ _id: new ObjectId(v2.data.id) });
    assert.equal(node.updatedBy, 'agent-a');
    assert.equal(node.converse[0].by, 'agent-a');
    assert.equal(node.diffs[0].by, 'agent-a');
    assert.equal(fs.readFileSync(path.join(docsRoot, 'plans', 'p.md'), 'utf8'), 'v3');

    const bad = await call(a, 'kg_create_node', { type: 'Plan', title: 'x', content: 'x', filename: '../escape.md' });
    assert.ok(bad.isError);
    assert.match(bad.text, /invalid filename/);
    await a.close();
  });

  await t.test('OAuth: full PKCE flow, refresh rotation, revocation', async () => {
    const client = await services.store.addOAuthClient({ name: 'web', resourcePath: '/mcp_pm' });
    const meta = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp_pm`)).json();
    assert.equal(meta.resource, `${base}/mcp_pm`);

    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const params = {
      client_id: client.clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', state: 's1',
      code_challenge: challenge, code_challenge_method: 'S256', resource: `${base}/mcp_pm`, response_type: 'code',
    };
    const page = await fetch(`${base}/oauth/authorize?${new URLSearchParams(params)}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /web/);

    const evilRedirect = await fetch(`${base}/oauth/authorize?${new URLSearchParams({ ...params, redirect_uri: 'https://evil.example/cb' })}`);
    assert.equal(evilRedirect.status, 400);

    const approve = await fetch(`${base}/oauth/authorize`, { method: 'POST', body: new URLSearchParams(params), redirect: 'manual' });
    assert.equal(approve.status, 302);
    const loc = new URL(approve.headers.get('location'));
    assert.equal(loc.searchParams.get('state'), 's1');
    const code = loc.searchParams.get('code');

    const tokenReq = extra => fetch(`${base}/oauth/token`, {
      method: 'POST',
      body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...extra }),
    });
    const wrongSecret = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', code: 'x', client_id: client.clientId, client_secret: 'bad' }),
    });
    assert.equal(wrongSecret.status, 400, 'unknown code fails before client check');

    const tok = await (await tokenReq({ grant_type: 'authorization_code', code, redirect_uri: params.redirect_uri, code_verifier: verifier })).json();
    assert.ok(tok.access_token, JSON.stringify(tok));
    const reuse = await tokenReq({ grant_type: 'authorization_code', code, redirect_uri: params.redirect_uri, code_verifier: verifier });
    assert.equal(reuse.status, 400, 'code is single use');

    const c = await connect(tok.access_token);
    assert.equal((await call(c, 'whoami')).data.name, 'web');
    await c.close();

    const refreshed = await (await tokenReq({ grant_type: 'refresh_token', refresh_token: tok.refresh_token })).json();
    assert.ok(refreshed.access_token);
    const again = await tokenReq({ grant_type: 'refresh_token', refresh_token: tok.refresh_token });
    assert.equal(again.status, 400, 'old refresh token no longer works');

    // Basic auth form of client credentials also works.
    const basic = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64')}` },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshed.refresh_token }),
    });
    const basicTok = await basic.json();
    assert.ok(basicTok.access_token);

    await services.store.revoke('web');
    const after = await fetch(`${base}/mcp_pm`, { method: 'POST', headers: { Authorization: `Bearer ${basicTok.access_token}` } });
    assert.equal(after.status, 401, 'revoked credential tokens stop working');
  });

  await t.test('static token rotate and revoke', async () => {
    const { token } = await services.store.addStaticToken({ name: 'agent-c' });
    const { token: newToken } = await services.store.rotate('agent-c');
    const old = await fetch(`${base}/mcp_pm`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(old.status, 401);
    const c = await connect(newToken);
    assert.equal((await call(c, 'whoami')).data.name, 'agent-c');
    await c.close();
    await services.store.revoke('agent-c');
    const revoked = await fetch(`${base}/mcp_pm`, { method: 'POST', headers: { Authorization: `Bearer ${newToken}` } });
    assert.equal(revoked.status, 401);
    await assert.rejects(services.store.addStaticToken({ name: 'agent-a' }), /already exists/);
  });
});
