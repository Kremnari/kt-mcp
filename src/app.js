const express = require('express');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { createOAuthRouter } = require('./auth/oauth');
const { bearerAuth } = require('./auth/middleware');
const { createCredentialStore } = require('./auth/store');
const { createPmService } = require('./services/pm');
const { createKgService } = require('./services/kg');
const { createPushService } = require('./services/push');
const { createDocsMirror } = require('./kg/docsMirror');
const { createRequestLog } = require('./requestLog');
const { buildServer } = require('./mcp/tools');
const { version } = require('../package.json');

// Claude's web frontend calls the MCP and OAuth routes straight from the browser, so they
// need CORS for its origins. Scoped to those routes only.
function corsFor(origins) {
  return (req, res, next) => {
    const origin = req.get('origin');
    if (origin && origins.includes(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
      res.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID');
      res.set('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  };
}

function buildServices({ config, mongo }) {
  const dbs = Object.fromEntries(Object.entries(config.db).map(([k, name]) => [k, mongo.db(name)]));
  const push = createPushService({ db: dbs.push, vapid: config.vapid });
  const docsMirror = createDocsMirror({ root: config.docsRoot, label: config.docsMirrorLabel });
  const onUrgentTask = push
    ? ({ id, title }) => push.send({
      title: 'New urgent task',
      body: title,
      url: config.pushTaskUrlTemplate ? config.pushTaskUrlTemplate.replace('{id}', id) : undefined,
    })
    : null;
  return {
    store: createCredentialStore(dbs.auth),
    requestLog: createRequestLog({ db: dbs.auth, collection: config.requestLogCollection, ttlDays: config.requestLogTtlDays }),
    pm: createPmService({ db: dbs.pm, onUrgentTask }),
    kg: createKgService({ db: dbs.kg, docsMirror }),
    push,
    docsMirror,
  };
}

function createApp({ config, services }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  const cors = corsFor(config.corsOrigins);

  app.get('/healthz', (req, res) => res.json({ ok: true }));

  const oauth = createOAuthRouter({ config, store: services.store });
  app.use(['/.well-known', '/oauth'], cors);
  app.use(oauth);

  const mcp = express.Router();
  mcp.use(cors);
  mcp.use(bearerAuth({
    store: services.store,
    resourcePath: config.mcpPath,
    wwwAuthenticate: `Bearer resource_metadata="${config.publicBaseUrl}/.well-known/oauth-protected-resource${config.mcpPath}"`,
  }));
  mcp.post('/', express.json({ limit: '2mb' }), async (req, res, next) => {
    try {
      // Stateless: a fresh server and transport per request, since one McpServer can only
      // hold one live transport at a time.
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const server = buildServer({ services, principal: req.principal, requestLog: services.requestLog, version });
      res.on('close', () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) { next(e); }
  });
  // With no session there is no notification stream to open or session to end; answer
  // GET/DELETE with a JSON-RPC 405 instead of an HTML 404 so probing clients read it as
  // "not supported".
  const methodNotAllowed = (req, res) => res.status(405).set('Allow', 'POST')
    .json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  mcp.get('/', methodNotAllowed);
  mcp.delete('/', methodNotAllowed);
  app.use(config.mcpPath, mcp);

  app.use((req, res) => res.status(404).json({ error: 'not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err);
    if (res.headersSent) return;
    res.status(500).json({ error: 'internal error' });
  });
  return app;
}

module.exports = { createApp, buildServices };
