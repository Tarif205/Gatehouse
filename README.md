# Agent-Ready MCP Platform

Turns a developer's **existing app** into **permission-checked MCP tools** that their
customers use through AI assistants, under each customer's own identity.

- **Developer side:** connect the repo (read-only) → analysis proposes tools → review, set
  access, publish → get an MCP link.
- **Customer side:** add the link to an assistant → sign in with the app's own login →
  every tool call passes five checks → the platform calls the app's real API as that customer.

The platform is **service-agnostic**. What differs per app is data in a *capability record*,
never code: one shared tool runtime serves support desks, shops, CRMs and ERPs alike.

**Status:** architecture complete; **slice 1 built and verified**. See
[docs/05_Slice_Map.md](agent-ready-mcp-platform_documents/docs/05_Slice_Map.md) for build order.

---

## Design documents

Start with [`CLAUDE.md`](agent-ready-mcp-platform_documents/CLAUDE.md), then the blueprint.
Full index: [`agent-ready-mcp-platform_documents/README.md`](agent-ready-mcp-platform_documents/README.md).

| Document | What it is |
|---|---|
| [01_Blueprint.md](agent-ready-mcp-platform_documents/docs/01_Blueprint.md) | Full architecture (source of truth), incl. section 16, legacy systems (Phase 2) |
| [02_Diagram_Walkthrough.md](agent-ready-mcp-platform_documents/docs/02_Diagram_Walkthrough.md) | Every box and all 45 arrows, in order |
| [03_Tech_Stack.md](agent-ready-mcp-platform_documents/docs/03_Tech_Stack.md) | Technologies, in build order |
| [04_Tool_Runtime_Guide.md](agent-ready-mcp-platform_documents/docs/04_Tool_Runtime_Guide.md) | How the MCP side and the tool runtime work |
| [05_Slice_Map.md](agent-ready-mcp-platform_documents/docs/05_Slice_Map.md) | Build order as vertical slices |
| [development_process.md](development_process.md) | The working method this project follows |
| [HANDOVER.md](HANDOVER.md) | **Takeover packet** — current state, what is and is not built, open decisions, next action |

---

## Repository layout

```
apps/tool-runtime      our one shared MCP server (the only app built so far)
packages/shared        the capability record's shape - the one definition both sides agree on
fixtures/              DEV-ONLY test scenery. Never shipped, never deployed.
  helpdesk             a stand-in for "the developer's running app"
  dev-pass             mints a test pass while the sign-in service does not exist yet
```

`fixtures/` sits **outside** `apps/` on purpose: `apps/*` are the product's containers, and
a fixture must never look like a ninth one. Each fixture is `private`, refuses to run when
`NODE_ENV=production`, and a test asserts nothing in `apps/` or `packages/` imports it.

---

## Running it locally

Requires Node (22 works; the stack targets 26 LTS), pnpm and Docker.

```bash
pnpm install
cp .env.example .env          # then fill in the two dev values
docker compose up -d          # PostgreSQL on 5433
pnpm db:push                  # create slice 1's tables
pnpm seed                     # one project, one live version, one tool, access rows
```

Two terminals:

```bash
pnpm dev:helpdesk             # the fixture app      -> http://localhost:4001
pnpm dev:runtime              # the tool runtime     -> http://localhost:4555
```

Then mint a pass and point an MCP client at `http://localhost:4555/helpdesk`:

```bash
pnpm --filter @fixtures/dev-pass mint alice helpdesk
```

### Ports

| Port | What | Why this one |
|---|---|---|
| **4555** | Tool runtime (MCP endpoint) | **Permanent dev port.** 8080 is commonly already in use, and 87xx fails with `EACCES` under Windows reserved port exclusions. 4555 is known-good. |
| 4001 | HelpDesk fixture | dev-only |
| 5433 | PostgreSQL | mapped off 5432 to avoid clashing with a local install |

Override with `TOOL_RUNTIME_PORT`, `HELPDESK_PORT`.

---

## Tests

```bash
pnpm test
```

17 tests: **11 acceptance** (slice 1's observable outcomes) and **6 architecture**. The
architecture tests check the things that are easy to lose quietly — that the runtime
contains no domain words, names no tool, and never imports a fixture.

The acceptance tests are mutation-checked: disabling the access lookup or the identity
guard turns the matching test red. A test that cannot fail proves nothing.

---

## Secrets

Real values live only in `.env`, which is git-ignored and has never been committed.
`.env.example` carries **names only**. The product code holds no fallback secret: it reads
the environment and fails closed. The two credential-shaped strings in the repo belong to
the dev fixtures, which cannot run in production.
