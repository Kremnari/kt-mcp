const NODE_TYPES = [
  'Project', 'Framework', 'Concept', 'Session', 'Section',
  'OpenThread', 'Spec', 'Plan', 'Schema', 'Data',
];

const EDGE_TYPES = [
  'BELONGS_TO', 'REALIZES', 'DERIVED_FROM', 'SUPERSEDES',
  'ELABORATES', 'BLOCKS', 'RESOLVES', 'REFERENCES',
];

// Shape of each type's `props` JSON.
// Types with `{}` take no props at all — status/open-resolved/superseded-ness for
// those types is derived from edges (RESOLVES, SUPERSEDES), never stored here.
const PROPS_SCHEMAS = {
  Project: {},
  Framework: { origin: { required: true, type: 'string' } },
  Concept: {
    stability: { required: true, type: 'enum', values: ['provisional', 'stable'] },
    // Durable concurrency lock used by an external headless runner; same shape and purpose as
    // Spec.staging below.
    staging: { required: false, type: 'object' },
  },
  Session: {},
  Section: {},
  OpenThread: {},
  Spec: {
    status: { required: true, type: 'enum', values: ['draft', 'approved'] },
    // Durable concurrency lock used by an external headless runner, not user-authored
    // content — { phase: 'feedback'|'plan', startedAt: <ISO date>, sessionId: <uuid> }, or
    // absent when nothing is running. No deeper shape validation (matches Data.payload's own
    // precedent for a plain-object prop).
    staging: { required: false, type: 'object' },
  },
  Plan: {},
  Schema: {},
  Data: { payload: { required: true, type: 'object' } },
};

function validateProps(type, props) {
  const shape = PROPS_SCHEMAS[type];
  if (!shape) return { valid: false, error: `unknown node type: ${type}` };
  const given = props ?? {};
  const unknown = Object.keys(given).filter(k => !(k in shape));
  if (unknown.length) return { valid: false, error: `unexpected props for ${type}: ${unknown.join(', ')}` };
  for (const [key, rule] of Object.entries(shape)) {
    const value = given[key];
    if (rule.required && value === undefined) return { valid: false, error: `${type} requires props.${key}` };
    if (value === undefined) continue;
    if (rule.type === 'enum' && !rule.values.includes(value)) {
      return { valid: false, error: `${type}.${key} must be one of: ${rule.values.join(', ')}` };
    }
    if (rule.type === 'string' && typeof value !== 'string') {
      return { valid: false, error: `${type}.${key} must be a string` };
    }
    if (rule.type === 'object' && (typeof value !== 'object' || value === null || Array.isArray(value))) {
      return { valid: false, error: `${type}.${key} must be a plain object` };
    }
  }
  return { valid: true };
}

module.exports = { NODE_TYPES, EDGE_TYPES, PROPS_SCHEMAS, validateProps };
