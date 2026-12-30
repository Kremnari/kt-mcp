// Minimal OAuth 2.1 authorization server for one operator: Protected Resource Metadata
// (RFC 9728), Authorization Server Metadata (RFC 8414), authorization code + PKCE (S256),
// rotating refresh tokens, and tokens bound to the resource they were issued for
// (RFC 8707). Clients are pre-registered with the credentials CLI; there is no dynamic
// client registration.
//
// There is no user login. Holding a registered client_id + client_secret is the
// credential; the approve screen only confirms which client is connecting.
const express = require('express');
const crypto = require('crypto');

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pathOf(uri) {
  try { return new URL(uri).pathname; } catch { return null; }
}

// RFC 8252 loopback redirect for native/CLI clients: http://localhost or 127.0.0.1,
// any port, path /callback.
function isLoopbackRedirect(uri) {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.pathname === '/callback';
  } catch { return false; }
}

// Client credentials may come in the body (client_secret_post) or a Basic header
// (client_secret_basic).
function clientCredentials(req) {
  const auth = req.get('authorization') || '';
  if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString();
    const i = decoded.indexOf(':');
    if (i > 0) {
      return { clientId: decodeURIComponent(decoded.slice(0, i)), clientSecret: decodeURIComponent(decoded.slice(i + 1)) };
    }
  }
  return { clientId: req.body.client_id, clientSecret: req.body.client_secret };
}

function createOAuthRouter({ config, store }) {
  const router = express.Router();
  const base = config.publicBaseUrl;
  const resourcePath = config.mcpPath;
  const resourceUri = `${base}${resourcePath}`;
  const allowedRedirect = uri => config.redirectUris.includes(uri) || (config.allowLoopbackRedirect && isLoopbackRedirect(uri));

  async function validateAuthorize(q) {
    if (pathOf(q.resource) !== resourcePath) return { error: 'resource is required and must name this server\'s MCP endpoint' };
    if (q.response_type !== undefined && q.response_type !== 'code') return { error: 'response_type must be code' };
    const client = await store.findOAuthClient(q.client_id, resourcePath);
    if (!client) return { error: 'unknown client_id for this resource' };
    if (q.code_challenge_method !== 'S256') return { error: 'code_challenge_method must be S256' };
    if (!q.code_challenge) return { error: 'code_challenge is required' };
    if (!allowedRedirect(q.redirect_uri)) return { error: 'redirect_uri not allowed' };
    return { client };
  }

  // RFC 9728 path-suffix form: the resource at /mcp is described at
  // /.well-known/oauth-protected-resource/mcp. The root form is served too, for clients
  // that try it first; it names the same single resource.
  const resourceMetadata = (req, res) => res.json({ resource: resourceUri, authorization_servers: [base] });
  router.get(`/.well-known/oauth-protected-resource${resourcePath}`, resourceMetadata);
  router.get('/.well-known/oauth-protected-resource', resourceMetadata);

  router.get('/.well-known/oauth-authorization-server', (req, res) => {
    res.json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    });
  });

  router.get('/oauth/authorize', async (req, res, next) => {
    try {
      const { error, client } = await validateAuthorize(req.query);
      if (error) return res.status(400).type('html').send(`<pre>${escapeHtml(error)}</pre>`);
      const fields = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource'];
      const hidden = fields
        .filter(f => typeof req.query[f] === 'string')
        .map(f => `<input type="hidden" name="${f}" value="${escapeHtml(req.query[f])}">`)
        .join('\n');
      res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'");
      res.type('html').send(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Approve MCP connection</title></head>
<body style="font-family: sans-serif; max-width: 420px; margin: 4rem auto; text-align: center;">
  <h2>Approve MCP connection?</h2>
  <p>Client <strong>${escapeHtml(client.name)}</strong> is asking for access to this MCP server.</p>
  <form method="POST" action="${escapeHtml(base)}/oauth/authorize">
    ${hidden}
    <button type="submit" style="font-size: 1rem; padding: 0.5rem 1.5rem;">Approve</button>
  </form>
</body></html>`);
    } catch (e) { next(e); }
  });

  router.post('/oauth/authorize', express.urlencoded({ extended: false }), async (req, res, next) => {
    try {
      const { error, client } = await validateAuthorize(req.body);
      if (error) return res.status(400).type('html').send(`<pre>${escapeHtml(error)}</pre>`);
      const code = await store.issueCode(client, {
        redirectUri: req.body.redirect_uri,
        codeChallenge: req.body.code_challenge,
        resource: req.body.resource,
      });
      const redirect = new URL(req.body.redirect_uri);
      redirect.searchParams.set('code', code);
      if (req.body.state !== undefined) redirect.searchParams.set('state', req.body.state);
      res.redirect(redirect.toString());
    } catch (e) { next(e); }
  });

  router.post('/oauth/token', express.urlencoded({ extended: false }), async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      const { grant_type } = req.body;
      const { clientId, clientSecret } = clientCredentials(req);

      if (grant_type === 'authorization_code') {
        const doc = await store.consumeCode(req.body.code);
        if (!doc) return res.status(400).json({ error: 'invalid_grant' });
        const cred = await store.credentialById(doc.credentialId);
        if (!cred || cred.clientId !== clientId || !await store.checkClientSecret(cred, clientSecret)) {
          return res.status(401).json({ error: 'invalid_client' });
        }
        if (doc.redirectUri !== req.body.redirect_uri) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
        }
        if (req.body.resource !== undefined && req.body.resource !== doc.resource) {
          return res.status(400).json({ error: 'invalid_target', error_description: 'resource mismatch' });
        }
        const challenge = crypto.createHash('sha256').update(req.body.code_verifier ?? '').digest('base64url');
        if (challenge !== doc.codeChallenge) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'code_verifier mismatch' });
        }
        return res.json(await store.issueTokens(cred, resourcePath));
      }

      if (grant_type === 'refresh_token') {
        const doc = await store.findRefreshToken(req.body.refresh_token);
        if (!doc) return res.status(400).json({ error: 'invalid_grant' });
        const cred = await store.credentialById(doc.credentialId);
        if (!cred || cred.clientId !== clientId || !await store.checkClientSecret(cred, clientSecret)) {
          return res.status(401).json({ error: 'invalid_client' });
        }
        const issued = await store.issueTokens(cred, doc.resourcePath, doc);
        if (!issued) return res.status(400).json({ error: 'invalid_grant' });
        return res.json(issued);
      }

      res.status(400).json({ error: 'unsupported_grant_type' });
    } catch (e) { next(e); }
  });

  return router;
}

module.exports = { createOAuthRouter, isLoopbackRedirect };
