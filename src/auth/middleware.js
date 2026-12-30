// Resolves the bearer token to a principal and attaches it as req.principal. Accepts a
// static token or an OAuth access token issued for this resource. Every credential has
// full permissions for now (scopes ['*']); requireScope is where finer permissions go.

function bearerAuth({ store, resourcePath, wwwAuthenticate }) {
  return async (req, res, next) => {
    try {
      const auth = req.get('authorization') || '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
      const principal = token
        ? (await store.principalForStaticToken(token)) || (await store.principalForAccessToken(token, resourcePath))
        : null;
      if (principal) {
        req.principal = principal;
        return next();
      }
      res.set('WWW-Authenticate', wwwAuthenticate);
      res.status(401).json({ error: 'unauthorized' });
    } catch (e) { next(e); }
  };
}

function hasScope(principal, scope) {
  return principal.scopes.includes('*') || principal.scopes.includes(scope);
}

module.exports = { bearerAuth, hasScope };
