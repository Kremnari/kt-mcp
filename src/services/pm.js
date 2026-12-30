// Projects and tasks. Ported from the original REST handlers; every write is stamped
// with the principal (the credential that made the call).
const { UserError, oid } = require('../errors');

const URGENCY = ['immediate', 'this-week', 'this-month', 'ongoing'];
const STATUS = ['not-started', 'in-progress', 'blocked', 'done'];
const URGENCY_RANK = { immediate: 0, 'this-week': 1, 'this-month': 2, ongoing: 3 };

function sortTasks(list) {
  return list.sort((a, b) => {
    const ua = URGENCY_RANK[a.urgency] ?? 99, ub = URGENCY_RANK[b.urgency] ?? 99;
    if (ua !== ub) return ua - ub;
    const da = a.dueDate ? +new Date(a.dueDate) : Infinity;
    const db = b.dueDate ? +new Date(b.dueDate) : Infinity;
    if (da !== db) return da - db;
    return +new Date(a.createdAt) - +new Date(b.createdAt);
  });
}

function createPmService({ db, onUrgentTask }) {
  const col = name => db.collection(name);

  async function hasParentCycle(taskId, candidateParentId) {
    const target = taskId.toString();
    let cur = candidateParentId.toString();
    const seen = new Set();
    while (cur) {
      if (cur === target) return true;
      if (seen.has(cur)) break;
      seen.add(cur);
      const t = await col('tasks').findOne({ _id: oid(cur) }, { projection: { parent: 1 } });
      cur = t?.parent?.toString() ?? null;
    }
    return false;
  }

  async function hasDependsCycle(taskId, depIds) {
    const target = taskId.toString();
    const seen = new Set();
    const queue = depIds.map(d => d.toString());
    while (queue.length) {
      const cur = queue.shift();
      if (cur === target) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const t = await col('tasks').findOne({ _id: oid(cur) }, { projection: { dependsOn: 1 } });
      if (t?.dependsOn?.length) queue.push(...t.dependsOn.map(d => d.toString()));
    }
    return false;
  }

  async function validateRelationships(taskId, parentOid, depOids) {
    if (parentOid && depOids?.some(d => d.toString() === parentOid.toString()))
      throw new UserError('parent cannot also appear in dependsOn');
    if (!taskId) return;
    if (parentOid && await hasParentCycle(taskId, parentOid)) throw new UserError('parent assignment creates a cycle');
    if (depOids?.length && await hasDependsCycle(taskId, depOids)) throw new UserError('dependsOn creates a cycle');
  }

  return {
    async listProjects() {
      return { items: await col('projects').find({ trashed: false }).toArray() };
    },

    async createProject(principal, { title, category = '', whatsNext, notes }) {
      if (!title) throw new UserError('title required');
      const doc = { title, category, status: 'not-started', trashed: false, createdAt: new Date(), createdBy: principal.name };
      if (whatsNext !== undefined) doc.whatsNext = whatsNext;
      if (notes !== undefined) doc.notes = notes;
      const r = await col('projects').insertOne(doc);
      return { id: r.insertedId };
    },

    async updateProject(principal, id, fields) {
      const allowed = ['title', 'category', 'status', 'whatsNext', 'notes'];
      const update = {};
      for (const k of allowed) if (fields[k] !== undefined) update[k] = fields[k];
      if (!Object.keys(update).length) throw new UserError('nothing to update');
      Object.assign(update, { updatedAt: new Date(), updatedBy: principal.name });
      const r = await col('projects').updateOne({ _id: oid(id) }, { $set: update });
      if (!r.matchedCount) throw new UserError('not found');
      return { matched: r.matchedCount };
    },

    async listTasks({ project, standalone }) {
      const q = { trashed: false };
      if (project) q.project = oid(project, 'project');
      if (standalone) q.project = null;
      return { items: sortTasks(await col('tasks').find(q).toArray()) };
    },

    async getTask(id) {
      const _id = oid(id);
      const task = await col('tasks').findOne({ _id });
      if (!task) throw new UserError('not found');
      const [children, deps, parentTask] = await Promise.all([
        col('tasks').find({ parent: _id, trashed: false }).toArray(),
        task.dependsOn?.length ? col('tasks').find({ _id: { $in: task.dependsOn } }).toArray() : [],
        task.parent ? col('tasks').findOne({ _id: task.parent }) : null,
      ]);
      return { item: { ...task, children, dependsOnPopulated: deps, parentTask } };
    },

    async createTask(principal, { title, project, parent, dependsOn = [], urgency, whatsNext, cost, dueDate, notes }) {
      if (!title) throw new UserError('title required');
      if (!URGENCY.includes(urgency)) throw new UserError(`urgency must be one of: ${URGENCY.join(', ')}`);
      const parentOid = parent ? oid(parent, 'parent') : null;
      const depOids = dependsOn.map(d => oid(d, 'dependsOn'));
      await validateRelationships(null, parentOid, depOids);

      const doc = {
        title, urgency, status: 'not-started', trashed: false, createdAt: new Date(), createdBy: principal.name,
        project: project ? oid(project, 'project') : null,
        parent: parentOid,
        dependsOn: depOids,
      };
      if (whatsNext !== undefined) doc.whatsNext = whatsNext;
      if (cost !== undefined) doc.cost = Number(cost);
      if (dueDate !== undefined) doc.dueDate = new Date(dueDate);
      if (notes !== undefined) doc.notes = notes;

      const r = await col('tasks').insertOne(doc);
      if (urgency === 'immediate' && onUrgentTask) {
        Promise.resolve(onUrgentTask({ id: r.insertedId, title })).catch(e => console.error('urgent-task push failed:', e.message));
      }
      return { id: r.insertedId };
    },

    async updateTask(principal, id, fields) {
      const taskId = oid(id);
      const existing = await col('tasks').findOne({ _id: taskId });
      if (!existing) throw new UserError('not found');

      const allowed = ['title', 'project', 'parent', 'dependsOn', 'urgency', 'status', 'whatsNext', 'cost', 'dueDate', 'notes'];
      const update = {};
      for (const k of allowed) if (fields[k] !== undefined) update[k] = fields[k];
      if (!Object.keys(update).length) throw new UserError('nothing to update');

      if (update.project !== undefined) update.project = update.project ? oid(update.project, 'project') : null;
      if (update.dueDate !== undefined) update.dueDate = update.dueDate ? new Date(update.dueDate) : null;
      if (update.cost !== undefined) update.cost = Number(update.cost);

      const newParent = update.parent !== undefined ? (update.parent ? oid(update.parent, 'parent') : null) : existing.parent;
      const newDeps = update.dependsOn !== undefined ? update.dependsOn.map(d => oid(d, 'dependsOn')) : existing.dependsOn;
      if (update.parent !== undefined) update.parent = newParent;
      if (update.dependsOn !== undefined) update.dependsOn = newDeps;

      await validateRelationships(taskId, newParent, newDeps);
      Object.assign(update, { updatedAt: new Date(), updatedBy: principal.name });
      const r = await col('tasks').updateOne({ _id: taskId }, { $set: update });
      return { matched: r.matchedCount };
    },

    async summary() {
      const [projs, allTasks] = await Promise.all([
        col('projects').find({ trashed: false }).toArray(),
        col('tasks').find({ trashed: false }).toArray(),
      ]);
      const childCount = {};
      for (const t of allTasks) {
        if (t.parent) childCount[t.parent.toString()] = (childCount[t.parent.toString()] || 0) + 1;
      }
      for (const t of allTasks) t.childCount = childCount[t._id.toString()] || 0;

      const projMap = {};
      for (const p of projs) projMap[p._id.toString()] = { project: p, tasks: [], costTotal: 0, blockedCount: 0 };
      const standalone = { tasks: [], costTotal: 0, blockedCount: 0 };
      for (const t of allTasks) {
        const bucket = t.project ? (projMap[t.project.toString()] ?? standalone) : standalone;
        bucket.tasks.push(t);
        if (t.cost) bucket.costTotal += t.cost;
        if (t.status === 'blocked') bucket.blockedCount++;
      }
      const actionable = t => t.status !== 'done' && t.status !== 'blocked';
      function withCounts(bucket) {
        bucket.openCount = bucket.tasks.filter(t => t.status !== 'done').length;
        bucket.doneCount = bucket.tasks.filter(t => t.status === 'done').length;
        bucket.nextTask = sortTasks(bucket.tasks.filter(actionable))[0] ?? null;
        return bucket;
      }
      for (const bucket of Object.values(projMap)) withCounts(bucket);
      withCounts(standalone);
      return {
        projects: Object.values(projMap),
        standalone,
        nextAction: sortTasks(allTasks.filter(actionable))[0] ?? null,
      };
    },

    async meta(type) {
      if (type === 'urgency') return { values: URGENCY };
      if (type === 'status') return { values: STATUS };
      if (type === 'category') {
        const values = await col('projects').distinct('category', { trashed: false, category: { $nin: [null, ''] } });
        return { values: values.sort() };
      }
      throw new UserError(`unknown meta type: ${type}`);
    },
  };
}

module.exports = { createPmService, URGENCY, STATUS, sortTasks };
