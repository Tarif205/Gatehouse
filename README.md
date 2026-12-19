# Agent-Ready MCP Platform

Turns a developer's **existing app** into **permission-checked MCP tools** that their
customers use through AI assistants, under each customer's own identity.

- **Developer side:** connect the repo (read-only) → analysis proposes tools → review, set
  access, publish → get an MCP link.
- **Customer side:** add the link to an assistant → sign in with the app's own login →
  every tool call passes five checks → the platform calls the app's real API as that customer.

The platform is **service-agnostic**. What differs per app is data in a *capability record*,
never code: one shared tool runtime serves support desks, shops, CRMs and ERPs alike.

**Status:** architecture complete; **slices 1-3 built and verified**. See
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
apps/tool-runtime      our one shared MCP server
apps/request-handler   the developer's side. So far only the access write path (slice 3).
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
pnpm dev:helpdesk             # the fixture app        -> http://localhost:4001
pnpm dev:runtime              # the tool runtime       -> http://localhost:8420
pnpm dev:access               # the access write path  -> http://localhost:8421
```

Then mint a pass and point an MCP client at `http://localhost:8420/helpdesk`:

```bash
pnpm --filter @fixtures/dev-pass mint alice helpdesk
```

### Ports

| Port | What | Override with |
|---|---|---|
| **8420** | Tool runtime (MCP endpoint) | `PORT`, or `TOOL_RUNTIME_PORT` |
| **8421** | Access write path (request handler) | `PORT`, or `REQUEST_HANDLER_PORT` |
| 4001 | HelpDesk fixture | `HELPDESK_PORT` |
| 4101 | HelpDesk fixture, under test | kept apart from 4001 so a dev server and a test run cannot collide |
| 4102 | Access write path, under test | as above |
| 5433 | PostgreSQL | `docker-compose.yml` |

`PORT` wins over an app's own variable, so a host that sets `PORT` needs no other change.
Each app prints the port it chose **and where that came from** on startup.

> **If a port will not open, the app says why.** It names the port, whether it is in use or
> blocked, and the command to run next — it never fails with a bare `EACCES`.
>
> On Windows, Hyper-V reserves blocks of ports at boot and **those blocks move**: 4555 was
> agreed as the permanent dev port on 18 Dec and was unusable by 19 Dec, with no change of
> ours. So no fixed number is permanently safe. List the ranges with
> `netsh interface ipv4 show excludedportrange protocol=tcp` and pick a port outside every
> one of them. Tests are unaffected — they call the runtime's handler directly, and only the
> fixtures listen.

---

## Tests

```bash
pnpm test
```

49 tests: **36 acceptance** (the observable outcomes of slices 1-3 and of the identity
work), **7 architecture** and **6 covering port selection and its error messages**. The architecture tests check the things that are easy to lose
quietly — that the runtime contains no domain words, names no tool, never imports a
fixture, and that dev-only surfaces refuse to run unguarded.

`pnpm test` loads `.env` itself, so a fresh clone needs no shell set-up.

The acceptance tests are mutation-checked: every claim above was confirmed to turn a test
red when the code behind it was broken on purpose — the access lookup, the identity guard,
the production refusal, the access-change record, and reading access fresh on every call.
A test that cannot fail proves nothing.

---

## Secrets

Real values live only in `.env`, which is git-ignored and has never been committed.
`.env.example` carries **names only**. The product code holds no fallback secret: it reads
the environment and fails closed. The identity signing key is generated locally with
`pnpm --filter @apps/tool-runtime keygen`; no key material is in the repo. The two credential-shaped strings in the repo belong to
the dev fixtures, which cannot run in production.
