# CLAUDE.md — Agent-Ready MCP Platform

## What this project is
A platform that turns a developer's **existing app** into **permission-checked MCP tools** that customers use through AI assistants (Claude, ChatGPT), under the customer's own identity.

- **Developer side:** connect GitHub (read-only) → AI-assisted analysis proposes tools → developer reviews, sets access, publishes → gets an MCP link.
- **Customer side:** add the MCP link to an assistant → sign in with the app's own login → every tool call passes five checks → our platform calls the app's real API as that customer.
- **Design case:** HelpDesk, a support-ticket app (developer Sara; customers Alice and Bob). The platform is service-agnostic (support, CRM, e-commerce, ERP, healthcare…).

**Status:** architecture blueprint complete (15 Dec 2026). **No code exists yet.**

## Read these first, in order
1. `docs/01_Blueprint.md` — the full architecture (source of truth). Key sections: 5 (containers), 6 (worker + agent), 7 (consolidated + unified diagram), 8–9 (developer and customer flows), 10 (how MCP is built), 11 (stored records), 12 (security), 13 (failures), 14 (technology), 15 (risks).
2. `docs/02_Diagram_Walkthrough.md` — every box and all 45 arrows of the big diagram, step by step.
3. `docs/03_Tech_Stack.md` — tools and frameworks, in build order.
4. `docs/04_Tool_Runtime_Guide.md` — how the MCP side works, the tool runtime's layers, a `server.ts` sketch, deployment.
5. `diagrams/` — `Full_Architecture_Diagram.{pdf,png,drawio,mmd}` (big diagram), `Unified_Architecture.{svg,png}` (one-page view).

## The 8 containers
| Container | Role |
|---|---|
| Developer dashboard | React web app: setup, review, access settings, publish |
| Request handler | NestJS API: jobs, review decisions, versions, publish, notices |
| Analysis worker | Background program, 6 steps: job runner → code fetcher → API and code reader → discovery agent (AI) → validator → proposal writer |
| Storage | PostgreSQL: all records (11 kinds) |
| Secret vault | Managed secret store: GitHub pass, app keys, sign-in keys |
| Sign-in service | OAuth 2.1 authorization server; sends customers to the app's own login; issues/cancels passes |
| Tool runtime | Our one shared MCP server (TypeScript MCP SDK, Streamable HTTP); no AI |
| Logs and monitoring | OpenTelemetry |

## Rules that must never be broken
- **Identity is never a tool input.** The customer's identity comes only from their sign-in pass.
- **Five checks on every tool call**, in order: pass valid · tool live · customer allowed right now (read fresh) · inputs correct · confirmation if needed. Any "no" → clear refusal, the app is never called.
- **AI only in the discovery agent** (worker step 4). The validator, publish and tool runtime are fixed code. The AI drafts; the developer decides.
- **Never run the developer's code.** The worker only reads one chosen commit; the runtime only calls the app's HTTP API.
- **GitHub access is read-only**, one repo, one chosen version.
- **Secrets live only in the vault.** Storage keeps references.
- **No code generation and no server per app.** One shared tool runtime serves every app from its live capability records. Publishing only marks a version live.
- **Save the job first** before any work; every action gets an action record + request ID (repeats return the saved answer).
- **Every record belongs to one project.** One developer's data never mixes with another's.
- Removing a customer's access takes effect on their **next** request.

## Terms
- **Job** — one analysis run (statuses: Submitted, Running, Waiting for permission, Ready for review, Failed).
- **Capability record** — one tool: name, description, inputs (JSON Schema), API operation (from OpenAPI), how identity is passed, effect/risk, needs confirmation, safe to repeat, who may use it.
- **Proposal** — the worker's draft records + findings for one job.
- **Version** — a set of approved records: draft, live or old.
- **Pass** — the customer's OAuth access token (no password inside).
- **Tool runtime** — our MCP server app (not the Node.js "runtime").

## Planned repo layout (monorepo: pnpm + Turborepo)
```
apps/dashboard        apps/request-handler   apps/analysis-worker
apps/sign-in          apps/tool-runtime      packages/shared (record types, schemas)
```
Each app builds into its own Docker image.

## Decisions to respect
- TypeScript on Node.js everywhere (including the agent). Developers' apps can be any language (OpenAPI-first discovery; deep checks for TS/JS first).
- PostgreSQL with jobs as locked rows (no queue). Docker on one cloud, one region.
- API-first execution: the runtime calls the app's existing HTTP API.
- v1 is API-first. Legacy systems are Phase 2 via a legacy adapter (blueprint section 16). Build the “call the app” step behind a connection type (`http` now).
- Publishing a version copies access forward only for tools whose operation, effect and risk are unchanged. Changed and new tools start with no access; a removed tool's access ends with its version; each copy is recorded. Rollback restores that version's own access (blueprint section 8.8).

## Open items (ask before assuming)
- How the customer's identity is passed to each developer's app (header, user token…).
- Cloud provider (Google Cloud or AWS) and region.
- Items marked **(proposal)** in `docs/04_Tool_Runtime_Guide.md` and **(new)** in `docs/03_Tech_Stack.md` are not yet confirmed decisions.
- Which legacy systems the company actually needs (decides which adapter kind is built first).
- Who installs and runs a legacy adapter — the developer, the company's IT, or us.
- Network direction for adapters: our runtime calls the adapter, or the adapter keeps an outbound connection to us.
- How customers sign in when a legacy system has no modern login (directory, SAML, other).
- How a legacy adapter proves who it is to our platform (mutual TLS, vault key, other).

## Working style for this repo
- The project owner is learning: explain in plain language, one step at a time, and keep decisions with the owner.
- When a change would alter an architectural decision above, say so and ask first.
- Suggested first build step: the tool runtime "hello tool" (see `docs/04_Tool_Runtime_Guide.md`, build order).
