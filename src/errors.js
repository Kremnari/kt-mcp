const { ObjectId } = require('mongodb');

// An error caused by the caller's input, safe to show to the client as-is.
class UserError extends Error {}

const OBJECT_ID_RE = /^[0-9a-f]{24}$/i;

function oid(id, label = 'id') {
  if (id instanceof ObjectId) return id;
  if (typeof id !== 'string' || !OBJECT_ID_RE.test(id)) throw new UserError(`${label} must be a 24-character hex ObjectId`);
  return new ObjectId(id);
}

module.exports = { UserError, oid, OBJECT_ID_RE };
