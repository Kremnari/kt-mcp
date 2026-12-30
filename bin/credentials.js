#!/usr/bin/env node
// Manage credentials. Each credential is one principal; writes and logged requests are
// attributed to its name.
//
//   add-oauth <name>      register an OAuth client for this server's MCP endpoint
//   add-static <name>     create a static bearer token
//   list                  list credentials (never shows secrets)
//   rotate <name>         new secret/token under the same name; the old one stops working
//   revoke <name>         disable a credential and drop its outstanding tokens
//
// Options for add-oauth / add-static:
//   --stdin   read an existing secret (add-static: the token) from stdin instead of
//             generating one, so a token already configured in a client keeps working.
//             add-oauth with --stdin reads "client_id:client_secret".
require('dotenv').config();
const { MongoClient } = require('mongodb');
const { loadConfig } = require('../src/config');
const { createCredentialStore } = require('../src/auth/store');
const { UserError } = require('../src/errors');

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => { data += c; });
    process.stdin.on('end', () => resolve(data.trim()));
    process.stdin.on('error', reject);
  });
}

function usage() {
  console.error('Usage: credentials <add-oauth|add-static|list|rotate|revoke> [name] [--stdin]');
  process.exitCode = 1;
}

async function run(store, config, [command, name, ...flags]) {
  const fromStdin = flags.includes('--stdin');
  const needName = ['add-oauth', 'add-static', 'rotate', 'revoke'];
  if (needName.includes(command) && !name) return usage();

  switch (command) {
    case 'add-oauth': {
      let given = {};
      if (fromStdin) {
        const [clientId, clientSecret] = (await readStdin()).split(':');
        if (!clientId || !clientSecret) throw new UserError('stdin must be client_id:client_secret');
        given = { clientId, clientSecret };
      }
      const c = await store.addOAuthClient({ name, resourcePath: config.mcpPath, ...given });
      console.log(`Registered OAuth client "${c.name}" for ${config.publicBaseUrl}${c.resourcePath}`);
      if (!fromStdin) {
        console.log(`  client_id:     ${c.clientId}`);
        console.log(`  client_secret: ${c.clientSecret}`);
        console.log('Enter these in the client\'s connector settings. The secret is not stored and will not be shown again.');
      }
      return;
    }
    case 'add-static': {
      const token = fromStdin ? await readStdin() : undefined;
      if (fromStdin && token.length < 32) throw new UserError('token from stdin must be at least 32 characters');
      const c = await store.addStaticToken({ name, token });
      console.log(`Created static token "${c.name}"`);
      if (!fromStdin) {
        console.log(`  token: ${c.token}`);
        console.log('Send it as "Authorization: Bearer <token>". It is not stored and will not be shown again.');
      }
      return;
    }
    case 'list': {
      const rows = await store.list();
      if (!rows.length) return console.log('No credentials yet.');
      for (const c of rows) {
        const state = c.revokedAt ? `revoked ${c.revokedAt.toISOString()}` : 'active';
        const extra = c.kind === 'oauth' ? ` client_id=${c.clientId} resource=${c.resourcePath}` : '';
        console.log(`${c.name.padEnd(24)} ${c.kind.padEnd(7)} ${state.padEnd(32)} scopes=${c.scopes.join(',')}${extra}`);
      }
      return;
    }
    case 'rotate': {
      const r = await store.rotate(name);
      console.log(`Rotated "${name}". The old secret no longer works.`);
      if (r.clientSecret) console.log(`  client_id:     ${r.clientId}\n  client_secret: ${r.clientSecret}`);
      else console.log(`  token: ${r.token}`);
      return;
    }
    case 'revoke':
      await store.revoke(name);
      console.log(`Revoked "${name}".`);
      return;
    default:
      return usage();
  }
}

async function main() {
  const config = loadConfig();
  const mongo = new MongoClient(config.mongoUri);
  await mongo.connect();
  try {
    const store = createCredentialStore(mongo.db(config.db.auth));
    await store.ensureIndexes();
    await run(store, config, process.argv.slice(2));
  } finally {
    await mongo.close();
  }
}

main().catch(e => {
  console.error(e instanceof UserError ? e.message : e);
  process.exitCode = 1;
});
