require('dotenv').config();
const { MongoClient } = require('mongodb');
const { loadConfig } = require('./config');
const { createApp, buildServices } = require('./app');

async function main() {
  const config = loadConfig();
  const mongo = new MongoClient(config.mongoUri);
  await mongo.connect();
  const services = buildServices({ config, mongo });
  await services.store.ensureIndexes();

  const app = createApp({ config, services });
  const server = app.listen(config.port, config.host, () => {
    console.log(`kt-mcp listening on ${config.host}:${config.port}, MCP at ${config.publicBaseUrl}${config.mcpPath}`);
    console.log(`request log: ${services.requestLog.enabled ? config.requestLogCollection : 'off'}; docs mirror: ${services.docsMirror.enabled ? config.docsRoot : 'off'}; push: ${services.push ? 'on' : 'off'}`);
  });

  const shutdown = () => server.close(() => mongo.close().finally(() => process.exit(0)));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch(e => {
  console.error(e.message);
  process.exit(1);
});
