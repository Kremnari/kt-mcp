// Knowledge graph: typed nodes and typed edges in two collections. A revision is a new
// node with a SUPERSEDES edge (new -> old); reading any ID in the chain returns the head.
const path = require('path');
const { diffLines } = require('diff');
const { UserError, oid } = require('../errors');
const { NODE_TYPES, EDGE_TYPES, validateProps } = require('../kg/schema');

const nowIso = () => new Date().toISOString();

function createKgService({ db, docsMirror }) {
  const nodes = db.collection('kg_nodes');
  const edges = db.collection('kg_edges');

  async function resolveHead(nodeId) {
    let current = nodeId;
    for (let i = 0; i < 100; i++) {
      const superseder = await edges.findOne({ to_id: current, edge_type: 'SUPERSEDES' });
      if (!superseder) return current;
      current = superseder.from_id;
    }
    throw new Error('SUPERSEDES chain exceeded 100 hops; possible cycle');
  }

  // Only the head of a SUPERSEDES chain carries live relationships, so readers can trust
  // raw edges without resolving chains themselves.
  async function migrateEdges(oldId, newId) {
    await edges.updateMany({ from_id: oldId, edge_type: { $ne: 'SUPERSEDES' } }, { $set: { from_id: newId } });
    await edges.updateMany({ to_id: oldId, edge_type: { $ne: 'SUPERSEDES' } }, { $set: { to_id: newId } });
  }

  async function groupedLinks(nodeId, direction) {
    const [self, other] = direction === 'in' ? ['to_id', 'from_id'] : ['from_id', 'to_id'];
    const list = await edges.find({ [self]: nodeId }).sort({ edge_type: 1, order: 1 }).toArray();
    const linked = await nodes.find({ _id: { $in: list.map(e => e[other]) } }).toArray();
    const byId = new Map(linked.map(n => [n._id.toString(), n]));
    const grouped = {};
    for (const e of list) {
      (grouped[e.edge_type] ??= []).push({ ...byId.get(e[other].toString()), order: e.order, edgeId: e._id });
    }
    return grouped;
  }

  return {
    resolveHead,

    async createNode(principal, { type, title, date, tags, content, props, notes, supersedes, filename }) {
      if (!NODE_TYPES.includes(type)) throw new UserError(`unknown node type: ${type}`);
      const propsCheck = validateProps(type, props ?? {});
      if (!propsCheck.valid) throw new UserError(propsCheck.error);

      let supersedesId = null;
      if (supersedes) {
        supersedesId = oid(supersedes, 'supersedes');
        const existing = await nodes.findOne({ _id: supersedesId });
        if (!existing) throw new UserError('supersedes target not found');
        if (existing.type !== type) throw new UserError('SUPERSEDES requires the same node type on both ends');
      }
      const mirrorPath = filename ? docsMirror.mirrorPath(type, filename) : null;

      const doc = {
        type, title,
        date: date ?? nowIso(),
        tags: tags ?? [],
        content,
        props: props ?? {},
        views: {},
        notes: notes ?? '',
        diffs: [],
        converse: [],
        converseStaging: null,
        trashed: null,
        mirrorPath,
        createdBy: principal.name,
      };

      // A brand-new mirror file is written before the insert with an exclusive flag, so a
      // failure writes nothing and leaves no DB record. An overwrite (supersede) is written
      // after the DB commit, so a failure leaves a stale file rather than one showing
      // content the DB never committed.
      if (mirrorPath && !supersedesId) await docsMirror.write(type, filename, content, { overwrite: false });

      const { insertedId } = await nodes.insertOne(doc);
      if (supersedesId) {
        await edges.insertOne({
          from_id: insertedId, to_id: supersedesId, edge_type: 'SUPERSEDES', order: 0,
          created_at: nowIso(), createdBy: principal.name,
        });
        await migrateEdges(supersedesId, insertedId);
      }
      if (mirrorPath && supersedesId) await docsMirror.write(type, filename, content, { overwrite: true });
      return { id: insertedId };
    },

    async getNode(id) {
      const headId = await resolveHead(oid(id));
      const item = await nodes.findOne({ _id: headId });
      if (!item) throw new UserError('not found');
      const [backlinks, outgoingLinks] = await Promise.all([groupedLinks(headId, 'in'), groupedLinks(headId, 'out')]);
      return { item, backlinks, outgoingLinks };
    },

    async listNodes({ type, tags, tagsMode }) {
      const query = { trashed: null };
      if (type) query.type = type;
      if (tags?.length) query.tags = tagsMode === 'all' ? { $all: tags } : { $in: tags };
      return { items: await nodes.find(query).sort({ date: -1 }).toArray() };
    },

    async createEdge(principal, { from, to, edgeType, order }) {
      if (!EDGE_TYPES.includes(edgeType)) throw new UserError(`unknown edge type: ${edgeType}`);
      if (from === to) throw new UserError('from and to must be different nodes');
      const fromId = oid(from, 'from');
      const toId = oid(to, 'to');
      const [fromNode, toNode] = await Promise.all([nodes.findOne({ _id: fromId }), nodes.findOne({ _id: toId })]);
      if (!fromNode || !toNode) throw new UserError('from/to node not found');

      if (edgeType === 'SUPERSEDES') {
        if (fromNode.type !== toNode.type) throw new UserError('SUPERSEDES requires the same node type on both ends');
        const [targetSuperseded, sourceSupersedes] = await Promise.all([
          edges.findOne({ to_id: toId, edge_type: 'SUPERSEDES' }),
          edges.findOne({ from_id: fromId, edge_type: 'SUPERSEDES' }),
        ]);
        if (targetSuperseded) throw new UserError('target node is already superseded by another node');
        if (sourceSupersedes) throw new UserError('source node already supersedes another node');
      }

      let resolvedOrder = order;
      if (resolvedOrder === undefined && edgeType === 'BELONGS_TO') {
        resolvedOrder = await edges.countDocuments({ to_id: toId, edge_type: 'BELONGS_TO' });
      }
      const { insertedId } = await edges.insertOne({
        from_id: fromId, to_id: toId, edge_type: edgeType, order: resolvedOrder ?? 0,
        created_at: nowIso(), createdBy: principal.name,
      });

      // Once a Plan REALIZES a Spec, the Plan takes over the Spec's container membership,
      // so the Spec isn't left as an orphan with no parent.
      if (edgeType === 'REALIZES') {
        await edges.updateMany({ from_id: toId, edge_type: 'BELONGS_TO' }, { $set: { from_id: fromId } });
      }
      if (edgeType === 'SUPERSEDES') await migrateEdges(toId, fromId);
      return { id: insertedId };
    },

    async updateNode(principal, id, { notes, tags, contentEdit, converseAppend }) {
      const _id = oid(id);
      const existing = await nodes.findOne({ _id });
      if (!existing) throw new UserError('not found');

      const set = {};
      const push = {};
      if (notes !== undefined) set.notes = notes;
      if (tags !== undefined) set.tags = tags;
      if (contentEdit !== undefined) {
        push.diffs = { timestamp: nowIso(), patch: diffLines(existing.content ?? '', contentEdit), by: principal.name };
        set.content = contentEdit;
      }
      if (converseAppend !== undefined) {
        const { src, message, node_ref } = converseAppend;
        if (!['note', 'assistant', 'system'].includes(src)) throw new UserError('converseAppend.src must be one of: note, assistant, system');
        let nodeRefId = null;
        if (node_ref) {
          nodeRefId = oid(node_ref, 'converseAppend.node_ref');
          if (!await nodes.findOne({ _id: nodeRefId })) throw new UserError('converseAppend.node_ref not found');
        }
        push.converse = { src, message, node_ref: nodeRefId, timestamp: nowIso(), by: principal.name };
      }
      if (!Object.keys(set).length && !Object.keys(push).length) throw new UserError('nothing to update');
      Object.assign(set, { updatedAt: nowIso(), updatedBy: principal.name });

      const update = { $set: set };
      if (Object.keys(push).length) update.$push = push;
      const result = await nodes.updateOne({ _id }, update);

      // Commit before overwrite, as in createNode: a failed export leaves a stale file.
      if (contentEdit !== undefined && existing.mirrorPath && docsMirror.enabled && docsMirror.mirrored(existing.type)) {
        await docsMirror.write(existing.type, path.posix.basename(existing.mirrorPath), contentEdit, { overwrite: true });
      }
      return { matched: result.matchedCount };
    },
  };
}

module.exports = { createKgService };
