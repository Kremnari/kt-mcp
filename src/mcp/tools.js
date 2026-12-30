// Tool definitions. Each tool validates its input with zod and calls a service in
// process; nothing goes over HTTP, so there are no internal routes to expose or reach.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');
const { UserError, OBJECT_ID_RE } = require('../errors');
const { URGENCY, STATUS } = require('../services/pm');
const { NODE_TYPES, EDGE_TYPES } = require('../kg/schema');

const id = label => z.string().regex(OBJECT_ID_RE, `${label} must be a 24-character hex ObjectId`).describe(label);
// Update fields that can be cleared: an ID, or '' to unset.
const clearableId = label => z.union([id(label), z.literal('')]).describe(`${label}, or '' to clear it`);
const tagsMode = z.enum(['any', 'all']).optional().describe('Match any (default) or all of the given tags');

function withoutUndefined(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

function buildServer({ services, principal, requestLog, version }) {
  const { pm, kg, push, docsMirror } = services;
  const server = new McpServer({ name: 'kt-mcp', version });

  // Wraps a handler: runs it, records the call, and turns the result or error into MCP
  // content. Only UserError messages reach the client; anything else is logged here and
  // reported generically.
  function register(name, spec, handler) {
    server.registerTool(name, spec, async args => {
      const started = Date.now();
      try {
        const data = await handler(args ?? {});
        requestLog.record({ principal, tool: name, args, ok: true, durationMs: Date.now() - started });
        return { content: [{ type: 'text', text: JSON.stringify({ result: 'ok', ...data }) }] };
      } catch (e) {
        const message = e instanceof UserError ? e.message : 'internal error';
        if (!(e instanceof UserError)) console.error(`tool ${name} failed:`, e);
        requestLog.record({ principal, tool: name, args, ok: false, error: e.message, durationMs: Date.now() - started });
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    });
  }

  register('whoami', {
    description: 'Show which credential this connection is using: its name, kind and permissions. Every write you make is recorded under this name.',
  }, async () => ({ name: principal.name, kind: principal.kind, scopes: principal.scopes }));

  // --- Projects and tasks ---

  register('pm_get_summary', {
    description: 'Project dashboard: every project with open and done task counts, its next task, and the single overall next action. Start here to decide what to work on. For saved session write-ups, use the knowledge graph instead.',
  }, () => pm.summary());

  register('pm_list_projects', {
    description: "List all projects that aren't trashed, with their status and what's next.",
  }, () => pm.listProjects());

  register('pm_list_tasks', {
    description: 'List tasks for one project (`project`), or only tasks with no project (`standalone: true`). With no filter, lists every task.',
    inputSchema: {
      project: id('Project ID to filter by').optional(),
      standalone: z.boolean().optional().describe('If true, only return tasks with no project'),
    },
  }, args => pm.listTasks(args));

  register('pm_get_task', {
    description: 'Read one task in full, including its subtasks, dependencies and parent task.',
    inputSchema: { id: id('Task ID') },
  }, ({ id: taskId }) => pm.getTask(taskId));

  register('pm_create_task', {
    description: 'Create a task, inside a project (`project`) or standalone. Urgency is required: immediate, this-week, this-month or ongoing. Put the reason for the task in `notes` so another agent can pick it up cold.',
    inputSchema: {
      title: z.string(),
      urgency: z.enum(URGENCY),
      project: id('Project ID, omit for a standalone task').optional(),
      parent: id('Parent task ID').optional(),
      dependsOn: z.array(id('Task ID')).optional().describe('Task IDs this task depends on'),
      whatsNext: z.string().optional(),
      cost: z.number().optional(),
      dueDate: z.string().optional().describe('ISO date string'),
      notes: z.string().optional(),
    },
  }, args => pm.createTask(principal, args));

  register('pm_create_project', {
    description: 'Create a project. Pass `whatsNext` so it shows a next step on the dashboard.',
    inputSchema: {
      title: z.string(),
      category: z.string().optional(),
      whatsNext: z.string().optional(),
      notes: z.string().optional(),
    },
  }, args => pm.createProject(principal, args));

  register('pm_update_task', {
    description: "Change fields on an existing task; only the fields you pass change. To close it, set status to done; this tool can't delete anything. Status changes are recorded under your credential's name; add a line to `notes` saying why.",
    inputSchema: {
      id: id('Task ID'),
      title: z.string().optional(),
      urgency: z.enum(URGENCY).optional(),
      status: z.enum(STATUS).optional(),
      project: clearableId('Project ID').optional(),
      parent: clearableId('Parent task ID').optional(),
      dependsOn: z.array(id('Task ID')).optional(),
      whatsNext: z.string().optional(),
      cost: z.number().optional(),
      dueDate: z.string().optional(),
      notes: z.string().optional(),
    },
  }, ({ id: taskId, ...fields }) => pm.updateTask(principal, taskId, withoutUndefined(fields)));

  register('pm_update_project', {
    description: "Change fields on an existing project; only the fields you pass change. To close it, set status to done; this tool can't delete anything. Status changes are recorded under your credential's name; add a line to `notes` saying why.",
    inputSchema: {
      id: id('Project ID'),
      title: z.string().optional(),
      category: z.string().optional(),
      status: z.enum(STATUS).optional(),
      whatsNext: z.string().optional(),
      notes: z.string().optional(),
    },
  }, ({ id: projectId, ...fields }) => pm.updateProject(principal, projectId, withoutUndefined(fields)));

  register('pm_get_meta', {
    description: 'List the allowed values for urgency, status or category, so writes use valid values.',
    inputSchema: { type: z.enum(['urgency', 'status', 'category']) },
  }, ({ type }) => pm.meta(type));

  // --- Knowledge graph ---

  const mirrorNote = docsMirror.enabled
    ? ' For Plan or Spec nodes, pass `filename` to mirror the content to a markdown file.'
    : '';

  register('kg_create_node', {
    description: `Create a knowledge-graph node: the place for specs, plans, concepts, session write-ups and data. To record a work session, create a Session node and attach Section nodes to it with BELONGS_TO (kg_create_edge). To revise an existing node as a new version, pass \`supersedes\` with the old node's ID instead of calling kg_update_node; the new node becomes the head.${mirrorNote}`,
    inputSchema: {
      type: z.enum(NODE_TYPES),
      title: z.string(),
      content: z.string(),
      date: z.string().optional().describe('ISO date string, defaults to now'),
      tags: z.array(z.string()).optional(),
      props: z.record(z.string(), z.any()).optional().describe('Type-specific properties, validated against the given `type`. Required: Framework needs origin (string); Concept needs stability (enum: provisional|stable); Spec needs status (enum: draft|approved); Data needs payload (object). Project/Session/Section/OpenThread/Plan/Schema take no props at all. Unknown keys for a type are rejected.'),
      notes: z.string().optional(),
      supersedes: id('ID of the node this one revises; must be the same `type`').optional(),
      ...(docsMirror.enabled ? {
        filename: z.string().optional().describe('Plain filename only (e.g. "2026-08-02-my-spec.md"); mirrors a Plan or Spec to a markdown file'),
      } : {}),
    },
  }, args => kg.createNode(principal, args));

  register('kg_get_node', {
    description: 'Read one knowledge-graph node by ID, with its incoming and outgoing edges grouped by type. Any ID in a SUPERSEDES chain returns the current head, so you always get the latest version.',
    inputSchema: { id: id('Node ID (any version in a SUPERSEDES chain resolves to the head)') },
  }, ({ id: nodeId }) => kg.getNode(nodeId));

  register('kg_list_nodes', {
    description: 'List knowledge-graph nodes, filtered by type and/or tags (match any or all). Trashed nodes are left out. Use this to find nodes; use kg_get_node to read one.',
    inputSchema: {
      type: z.enum(NODE_TYPES).optional(),
      tags: z.array(z.string()).optional(),
      tagsMode,
    },
  }, args => kg.listNodes(args));

  register('kg_create_edge', {
    description: "Link two existing knowledge-graph nodes. BELONGS_TO puts a node inside a container (such as a Project, Session or Spec) and appends it unless you pass `order`. SUPERSEDES between two existing nodes of the same type (neither already in another SUPERSEDES chain) moves the old node's other edges onto the new one. To create a new node that supersedes an old one in one step, use kg_create_node with `supersedes`.",
    inputSchema: {
      from: id('Source node ID'),
      to: id('Target node ID'),
      edgeType: z.enum(EDGE_TYPES),
      order: z.number().optional(),
    },
  }, args => kg.createEdge(principal, args));

  register('kg_update_node', {
    description: 'Edit an existing knowledge-graph node in place: notes, tags, content, or a new entry in its converse log. Use this for small fixes and annotations; for a real revision, create a new node with kg_create_node and `supersedes` instead. Content edits are stored as a line diff. Only the fields you pass change.',
    inputSchema: {
      id: id('Node ID'),
      notes: z.string().optional(),
      tags: z.array(z.string()).optional(),
      contentEdit: z.string().optional().describe('Full replacement content; diffed against the existing content, not merged'),
      converseAppend: z.object({
        src: z.enum(['note', 'assistant', 'system']),
        message: z.string(),
        node_ref: id('ID of another node to attach as context for this entry').optional(),
      }).optional().describe("Append one entry to this node's converse thread: a lightweight in-node conversation log, separate from notes and content"),
    },
  }, ({ id: nodeId, ...fields }) => kg.updateNode(principal, nodeId, withoutUndefined(fields)));

  // --- Notifications (only when web push is configured) ---

  if (push) {
    register('notify_user', {
      description: "Send a push notification to the operator's phone and browser. Use it only for something worth interrupting them for now: a long task finished, a decision only they can make, or something urgent. Not for routine progress. Pass a relative `url` to open the matching page.",
      inputSchema: {
        title: z.string().describe('Notification title'),
        body: z.string().optional().describe('Notification body text'),
        url: z.string().optional().describe('Relative path to open when the notification is clicked'),
      },
    }, ({ title, body, url }) => push.send({ title, body, url, originator: principal.name }));
  }

  return server;
}

module.exports = { buildServer };
