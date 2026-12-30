// Credential store. Each credential is one principal: the name every request and write
// made with it is attributed to. Two kinds:
//   oauth  - a pre-registered OAuth client (client_id + client_secret) for one resource;
//            clients such as claude.ai sign in through /oauth/authorize and /oauth/token.
//   static - a long-lived bearer token, for clients that accept a header (Claude Code).
// Only SHA-256 hashes of secrets and tokens are stored. Every secret is 32 random
// bytes, so a fast hash is enough; there's nothing to brute-force.
const crypto = require('crypto');
const { UserError } = require('../errors');

const CODE_TTL_MS = 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const randomHex = bytes => crypto.randomBytes(bytes).toString('hex');

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''));
  const bufB = Buffer.from(String(b ?? ''));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function principalOf(cred) {
  return { name: cred.name, kind: cred.kind, scopes: cred.scopes, credentialId: cred._id };
}

function createCredentialStore(db) {
  const creds = db.collection('mcp_credentials');
  const codes = db.collection('mcp_oauth_codes');
  const tokens = db.collection('mcp_oauth_tokens');

  async function ensureIndexes() {
    await creds.createIndex({ name: 1 }, { unique: true });
    await creds.createIndex({ clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } });
    await creds.createIndex({ secretHash: 1 });
    await codes.createIndex({ codeHash: 1 }, { unique: true });
    await codes.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await tokens.createIndex({ accessTokenHash: 1 }, { unique: true });
    await tokens.createIndex({ refreshTokenHash: 1 }, { unique: true });
    await tokens.createIndex({ refreshTokenExpiresAt: 1 }, { expireAfterSeconds: 0 });
  }

  const active = { revokedAt: null };

  async function insertCredential(doc) {
    if (!NAME_RE.test(doc.name)) throw new UserError('name must be lowercase letters, digits, dot, dash or underscore (max 64)');
    try {
      await creds.insertOne({ scopes: ['*'], createdAt: new Date(), revokedAt: null, ...doc });
    } catch (e) {
      if (e.code === 11000) throw new UserError(`a credential named "${doc.name}" or with that client_id already exists`);
      throw e;
    }
  }

  return {
    ensureIndexes,

    // --- management (CLI) ---

    async addOAuthClient({ name, resourcePath, clientId = randomHex(16), clientSecret = randomHex(32) }) {
      await insertCredential({ kind: 'oauth', name, resourcePath, clientId, secretHash: hash(clientSecret) });
      return { name, resourcePath, clientId, clientSecret };
    },

    async addStaticToken({ name, token = randomHex(32) }) {
      await insertCredential({ kind: 'static', name, secretHash: hash(token) });
      return { name, token };
    },

    async list() {
      return creds.find({}, { projection: { secretHash: 0 } }).sort({ createdAt: 1 }).toArray();
    },

    async revoke(name) {
      const cred = await creds.findOne({ name, ...active });
      if (!cred) throw new UserError(`no active credential named "${name}"`);
      await creds.updateOne({ _id: cred._id }, { $set: { revokedAt: new Date() } });
      await tokens.deleteMany({ credentialId: cred._id });
      await codes.deleteMany({ credentialId: cred._id });
    },

    // New secret (oauth) or token (static) under the same name; old one stops working
    // and outstanding OAuth tokens are dropped.
    async rotate(name) {
      const cred = await creds.findOne({ name, ...active });
      if (!cred) throw new UserError(`no active credential named "${name}"`);
      const secret = randomHex(32);
      await creds.updateOne({ _id: cred._id }, { $set: { secretHash: hash(secret), rotatedAt: new Date() } });
      await tokens.deleteMany({ credentialId: cred._id });
      return cred.kind === 'oauth' ? { name, clientId: cred.clientId, clientSecret: secret } : { name, token: secret };
    },

    // --- request-time lookups ---

    async findOAuthClient(clientId, resourcePath) {
      if (typeof clientId !== 'string') return null;
      return creds.findOne({ kind: 'oauth', clientId, resourcePath, ...active });
    },

    async checkClientSecret(cred, clientSecret) {
      return !!cred && safeEqual(hash(clientSecret ?? ''), cred.secretHash);
    },

    async principalForStaticToken(token) {
      const cred = await creds.findOne({ kind: 'static', secretHash: hash(token), ...active });
      return cred ? principalOf(cred) : null;
    },

    async principalForAccessToken(token, resourcePath) {
      const doc = await tokens.findOne({ accessTokenHash: hash(token) });
      if (!doc || doc.accessTokenExpiresAt <= new Date() || doc.resourcePath !== resourcePath) return null;
      const cred = await creds.findOne({ _id: doc.credentialId, ...active });
      return cred ? principalOf(cred) : null;
    },

    async issueCode(cred, { redirectUri, codeChallenge, resource }) {
      const code = randomHex(32);
      await codes.insertOne({
        codeHash: hash(code), credentialId: cred._id, redirectUri, codeChallenge, resource,
        expiresAt: new Date(Date.now() + CODE_TTL_MS),
      });
      return code;
    },

    // Single use: deleted on first read, whatever happens next.
    async consumeCode(code) {
      const doc = await codes.findOneAndDelete({ codeHash: hash(code ?? '') });
      if (!doc || doc.expiresAt < new Date()) return null;
      return doc;
    },

    async findRefreshToken(refreshToken) {
      const doc = await tokens.findOne({ refreshTokenHash: hash(refreshToken ?? '') });
      if (!doc || doc.refreshTokenExpiresAt < new Date()) return null;
      return doc;
    },

    async credentialById(id) {
      return creds.findOne({ _id: id, ...active });
    },

    // Issues a new access + refresh pair. Passing the old token record rotates it in place,
    // so a refresh token works once. Returns null if it was already used.
    async issueTokens(cred, resourcePath, existing) {
      const accessToken = randomHex(32);
      const refreshToken = randomHex(32);
      const now = Date.now();
      const record = {
        credentialId: cred._id,
        resourcePath,
        accessTokenHash: hash(accessToken),
        accessTokenExpiresAt: new Date(now + ACCESS_TOKEN_TTL_MS),
        refreshTokenHash: hash(refreshToken),
        refreshTokenExpiresAt: new Date(now + REFRESH_TOKEN_TTL_MS),
      };
      if (existing) {
        // Conditional on the old refresh hash, so two concurrent refreshes with the same
        // token can't both succeed.
        const r = await tokens.updateOne({ _id: existing._id, refreshTokenHash: existing.refreshTokenHash }, { $set: record });
        if (!r.modifiedCount) return null;
      } else await tokens.insertOne({ ...record, createdAt: new Date() });
      return {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_MS / 1000,
        refresh_token: refreshToken,
      };
    },
  };
}

module.exports = { createCredentialStore, hash, safeEqual };
