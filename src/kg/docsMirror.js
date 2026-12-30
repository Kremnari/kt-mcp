// Optional markdown mirror for Plan and Spec nodes: their content is written to
// <DOCS_ROOT>/plans/<filename> or <DOCS_ROOT>/specs/<filename> on the same call that
// creates, supersedes or edits the node, so a git repo pointed at DOCS_ROOT tracks
// every real revision.
const fs = require('fs/promises');
const path = require('path');
const { UserError } = require('../errors');

// Whitelist, not blacklist: ASCII word characters, dots and dashes, ending in .md. This
// alone rules out every path separator and `..` segment, so a model-controlled filename
// can't leave the target folder.
const FILENAME_RE = /^[\w.-]+\.md$/;
const SUBDIRS = { Plan: 'plans', Spec: 'specs' };

function createDocsMirror({ root, label }) {
  const enabled = !!root;
  const base = enabled ? path.resolve(root) : null;

  function resolve(type, filename) {
    const sub = SUBDIRS[type];
    if (!sub) return null;
    if (typeof filename !== 'string' || !FILENAME_RE.test(filename)) throw new UserError('invalid filename: use a plain name ending in .md');
    const dir = path.join(base, sub);
    const resolved = path.resolve(dir, filename);
    if (!resolved.startsWith(dir + path.sep)) throw new UserError('invalid filename');
    return { resolved, stored: path.posix.join(label, sub, filename) };
  }

  return {
    enabled,
    mirrored: type => type in SUBDIRS,
    // Path recorded on the node, without writing anything.
    mirrorPath(type, filename) {
      if (!enabled) throw new UserError('the docs mirror is not enabled on this server, so `filename` is not accepted');
      return resolve(type, filename)?.stored ?? null;
    },
    async write(type, filename, content, { overwrite }) {
      if (!enabled) return null;
      const target = resolve(type, filename);
      if (!target) return null;
      await fs.mkdir(path.dirname(target.resolved), { recursive: true });
      await fs.writeFile(target.resolved, content, overwrite ? {} : { flag: 'wx' });
      return target.resolved;
    },
  };
}

module.exports = { createDocsMirror, FILENAME_RE };
