// Optional log of every tool call: who called it, which tool, a trimmed copy of the
// arguments, whether it succeeded and how long it took. Off unless
// REQUEST_LOG_COLLECTION is set. Writes are fire-and-forget so a logging failure never
// fails the call itself.
const MAX_ARGS_CHARS = 2000;

function trimArgs(args) {
  const json = JSON.stringify(args ?? {});
  return json.length <= MAX_ARGS_CHARS ? json : `${json.slice(0, MAX_ARGS_CHARS)}…(${json.length} chars)`;
}

function createRequestLog({ db, collection, ttlDays }) {
  if (!collection) return { enabled: false, record() {}, ready: Promise.resolve() };
  const col = db.collection(collection);
  const ready = Promise.all([
    col.createIndex({ at: 1 }, ttlDays > 0 ? { expireAfterSeconds: Math.round(ttlDays * 86400) } : {}),
    col.createIndex({ principal: 1, at: -1 }),
  ]).catch(e => console.error('request log: index setup failed:', e.message));

  return {
    enabled: true,
    ready,
    record({ principal, tool, args, ok, error, durationMs }) {
      col.insertOne({
        at: new Date(),
        principal: principal.name,
        credentialKind: principal.kind,
        tool,
        args: trimArgs(args),
        ok,
        ...(error ? { error: String(error).slice(0, 500) } : {}),
        durationMs,
      }).catch(e => console.error('request log write failed:', e.message));
    },
  };
}

module.exports = { createRequestLog, trimArgs };
