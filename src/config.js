// All host-specific values come from the environment. Nothing in the code names a real
// host, path or account; see .env.example for what each setting does.

function list(value, fallback) {
  if (value === undefined) return fallback;
  return value.split(',').map(s => s.trim()).filter(Boolean);
}

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function loadConfig(env = process.env) {
  const mcpPath = env.MCP_PATH || '/mcp';
  if (!mcpPath.startsWith('/') || mcpPath.slice(1).includes('/')) {
    throw new Error('MCP_PATH must be a single path segment starting with /, e.g. /mcp');
  }
  if (!env.MONGODB_URI) throw new Error('MONGODB_URI is required');
  if (!env.PUBLIC_BASE_URL) throw new Error('PUBLIC_BASE_URL is required (the https origin clients reach this server at)');

  const defaultDb = env.MONGODB_DB || 'kt_mcp';
  return {
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 3000),
    publicBaseUrl: env.PUBLIC_BASE_URL.replace(/\/+$/, ''),
    mcpPath,
    mongoUri: env.MONGODB_URI,
    db: {
      auth: env.AUTH_DB || defaultDb,
      pm: env.PM_DB || defaultDb,
      kg: env.KG_DB || defaultDb,
      push: env.PUSH_DB || defaultDb,
    },
    corsOrigins: list(env.CORS_ORIGINS, ['https://claude.ai', 'https://claude.com']),
    redirectUris: list(env.OAUTH_REDIRECT_URIS, [
      'https://claude.ai/api/mcp/auth_callback',
      'https://claude.com/api/mcp/auth_callback',
    ]),
    allowLoopbackRedirect: bool(env.OAUTH_ALLOW_LOOPBACK_REDIRECT, true),
    // Empty or unset turns the request log off entirely.
    requestLogCollection: env.REQUEST_LOG_COLLECTION || '',
    requestLogTtlDays: Number(env.REQUEST_LOG_TTL_DAYS || 90),
    // Empty or unset turns the Plan/Spec markdown mirror off; `filename` is then rejected.
    docsRoot: env.DOCS_ROOT || '',
    // Prefix stored in a node's mirrorPath, so stored paths can match an existing layout.
    docsMirrorLabel: env.DOCS_MIRROR_LABEL || 'docs',
    vapid: env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT
      ? { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT }
      : null,
    // `{id}` is replaced with the new task's ID. Empty means the push has no link.
    pushTaskUrlTemplate: env.PUSH_TASK_URL_TEMPLATE || '',
  };
}

module.exports = { loadConfig };
