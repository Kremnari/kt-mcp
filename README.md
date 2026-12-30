# kt-mcp: a self-hosted MCP server for projects, tasks and a knowledge graph

A small Node/Express server that gives AI agents (Claude.ai, Claude Code, and anything else that speaks the [Model Context Protocol](https://modelcontextprotocol.io)) one endpoint for a personal project tracker and a versioned knowledge graph, both stored in MongoDB. It runs in Docker on a home Linux box behind a Cloudflare Tunnel, signs remote clients in with its own small OAuth 2.1 layer, and records which credential made every write.

I built it so my AI sessions stop starting from zero. Plans, specs, design notes and the task list live in one place that every agent can read and write, instead of in chat history that disappears between sessions.

## What it does

- **15 MCP tools on one endpoint:**
  - **Knowledge graph (`kg_*`):** typed nodes (Project, Framework, Concept, Session, Section, OpenThread, Spec, Plan, Schema, Data) and typed edges (BELONGS_TO, REALIZES, DERIVED_FROM, SUPERSEDES, ELABORATES, BLOCKS, RESOLVES, REFERENCES).
  - **Projects and tasks (`pm_*`):** projects, standalone or nested tasks, dependencies with cycle checks, urgency and status enums, and a dashboard call that returns the single next action.
  - **`whoami`:** tells the agent which credential it is connected as.
  - **`notify_user`** (when web push is configured): a push notification to the operator's phone and browser, for things worth interrupting them for.
- **Every write is attributed.** Each credential is a named principal. Projects, tasks, nodes, edges, content diffs and converse entries record `createdBy` / `updatedBy` from the credential that made the call, not from anything the agent claims about itself.
- **Optional request log:** set `REQUEST_LOG_COLLECTION` and every tool call is logged with principal, tool, trimmed arguments, result and duration, with a TTL. Leave it empty and the logging code isn't loaded.
- **Versioning without a second collection:** a revision is a new node with a SUPERSEDES edge to the old one. Reading any ID in the chain returns the current head, and the old node's other edges move to the head. Small in-place edits are stored as line diffs.
- **Optional git mirror for documents:** Plan and Spec nodes can mirror their content to a markdown file under `DOCS_ROOT`, written on the same call that creates, supersedes or edits the node, so a git repo there tracks every real revision. Filenames are whitelisted (`^[\w.-]+\.md$`), so a model-chosen name can't leave the folder.
- **Stateless Streamable HTTP transport:** POST handles JSON-RPC; GET and DELETE return a JSON-RPC 405 instead of an HTML 404, so clients that probe for a notification stream get a clean "not supported".

## Architecture

```
MCP client (Claude.ai, Claude Code, ...)
        │  HTTPS
Cloudflare edge ──► cloudflared ──► reverse proxy (optional) ──► kt-mcp (Docker)
                                     ├── /mcp           MCP endpoint (bearer auth → principal)
                                     ├── /.well-known/* OAuth discovery
                                     ├── /oauth/*       authorize + token
                                     └── /healthz
                                              │
                                           MongoDB
```

Those four routes are the whole HTTP surface; anything else is a 404. Tools call the project and graph services in process, so there are no internal REST routes behind the MCP layer to expose by accident or to reach through a crafted ID. IDs are validated as ObjectIds at the tool schema.

My own box runs it the way a fresh install would: cloudflared and Nginx Proxy Manager are containers, kt-mcp joins the proxy's Docker network with no host port, and MongoDB on the host listens only on loopback and that network's gateway.

Cloudflare is only the transport. All authentication happens in the server, so it works the same behind any reverse proxy, tunnel or CDN.

## Signing in

There are two kinds of credential, both managed with the CLI below. Each one is a named principal with its own permissions; for now every credential gets full access (`scopes: ['*']`), and the check is in place for finer permissions later.

- **Static bearer tokens**, for clients that accept a header, such as Claude Code.
- **OAuth clients**, for Claude.ai custom connectors and other clients that need OAuth. The server implements what one operator needs: Protected Resource Metadata (RFC 9728), Authorization Server Metadata (RFC 8414), the authorization-code flow with PKCE (S256 only), one-hour access tokens, 30-day refresh tokens that rotate on every use, and tokens bound to the resource they were issued for (RFC 8707). Clients are pre-registered, so there is no dynamic client registration.

Redirect URIs are allowlisted (the claude.ai and claude.com callbacks by default, plus RFC 8252 loopback `http://localhost:<port>/callback` for CLI clients). Only SHA-256 hashes of client secrets, tokens and authorization codes are stored, in MongoDB, with TTL indexes clearing expired ones.

**There is no user login.** The approve screen confirms which client is connecting, but holding a registered client ID and secret is the credential. That fits a single-operator server; a multi-user deployment would put a real login in front of `/oauth/authorize`.

## Problems worth writing about

**Cloudflare was eating the connector's requests.** Claude.ai finished the OAuth flow and then never called the MCP endpoint, with no error anywhere. My server logs showed the discovery and token routes being hit and nothing after. The cause was Cloudflare's bot protection (the AI crawler rules) blocking Anthropic's server-to-server requests at the edge, before they reached the tunnel. Allowing that traffic fixed it. If you put an MCP server behind Cloudflare, check this first.

**Two MCP paths on one host.** A second endpoint on the same domain completed OAuth but never listed its tools, while the first kept working. The cause was shared OAuth discovery: clients look for `/.well-known/oauth-protected-resource/<path>` first and fall back to the root, and the root document named the other path. The fix was one discovery document per resource path, each naming its own path as the `resource`, and tokens that only work for the resource they were issued for. This server keeps that design and serves one resource.

**Why not Cloudflare Access in front?** Claude.ai's connector can't complete an Access login or send service-token headers, so the MCP hostname has to stay outside Access, and Cloudflare's MCP server portals would still need the server's own OAuth endpoints public. Doing authentication in the server keeps one gate instead of two half-gates, and keeps the server portable.

## Running it

Requires Docker with Compose v2.24 or newer (or Node.js 20+ and MongoDB without Docker).

```bash
git clone <this repo> && cd kt-mcp
cp .env.example .env        # set MONGODB_URI and PUBLIC_BASE_URL at least
```

Pick how it runs:

```bash
# Everything bundled: app + MongoDB + cloudflared (set TUNNEL_TOKEN, and
# MONGODB_URI=mongodb://mongo:27017). In the Cloudflare dashboard, route your
# public hostname to http://app:3000.
docker compose --profile mongo --profile tunnel up -d

# App only, published on 127.0.0.1:$APP_PORT; bring your own MongoDB and proxy.
docker compose up -d

# Behind a reverse proxy that already runs in Docker (Nginx Proxy Manager, Traefik,
# Caddy): join its network, publish nothing on the host, and forward the proxy's
# hostname to http://kt-mcp:3000. Set PROXY_NETWORK in .env.
docker compose -f compose.yml -f compose.proxy.yml up -d

# Without Docker
npm ci && npm start
```

Then create credentials and add the server to your clients:

```bash
docker compose exec app node bin/credentials.js add-static claude-code
docker compose exec app node bin/credentials.js add-oauth claude-web
docker compose exec app node bin/credentials.js list
docker compose exec app node bin/credentials.js rotate claude-code
docker compose exec app node bin/credentials.js revoke claude-web
```

- **Claude Code:** `claude mcp add --transport http kt-mcp https://<your-host>/mcp --header "Authorization: Bearer <token>"`
- **Claude.ai:** Settings → Connectors → Add custom connector, with URL `https://<your-host>/mcp` and the client ID and secret from `add-oauth` under the advanced settings.

Give each agent or device its own credential; that name is what shows up on its writes and in the request log.

## Configuration

All secrets and host-specific values come from `.env`; nothing in the code names a real host, path or account. See [`.env.example`](.env.example) for every setting with a one-line description.

## Tests

```bash
npm test                                          # unit tests
TEST_MONGODB_URI=mongodb://localhost:27017 npm test   # plus end-to-end tests
```

The end-to-end tests run a real server against a throwaway database and cover the full OAuth flow (PKCE, single-use codes, refresh rotation, revocation), write attribution, the request log, SUPERSEDES head resolution and edge migration, the docs mirror, CORS scoping, and path-traversal rejection.

## What's next

- Real permissions per credential (read-only, per-tool or per-area scopes) on top of the existing scope check.
- A small dashboard for credentials and the request log, instead of the CLI.
- Graph-style redesign of the task tracker so goals and tasks live in the knowledge graph too.

## License

MIT, see [LICENSE](LICENSE).
