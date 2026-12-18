# Tech stack — Agent-Ready MCP Platform

As of 18 Dec 2026. Listed in build order. Where two names are given (`A / B`), A is the recommended pick and B the alternative.

**Language decision:** TypeScript on Node.js for the whole platform, including the analysis worker and its discovery agent. Reasons: the real TypeScript compiler (needed for deep checks of TypeScript/JavaScript apps) only runs in Node.js; the official MCP TypeScript SDK is the main reference SDK; one language for every container. Developers' apps can be in any language: discovery reads their OpenAPI description.

Items marked **(new)** are additions that are not yet in the blueprint's technology section (`01_Blueprint.md`, section 14).

## 1. Foundation
- TypeScript
- Node.js 26 LTS
- pnpm (workspaces)
- Turborepo (monorepo)
- Biome (lint + format)
- Zod v4 (schemas and validation in code)
- Docker

## 2. Storage
- PostgreSQL 18 / 19 (managed: Cloud SQL or Amazon RDS)
- Drizzle ORM
- Jobs as locked rows: `SELECT … FOR UPDATE SKIP LOCKED` (no separate queue)
- `LISTEN/NOTIFY` to tell the tool runtime a new version is live **(proposal)**

## 3. Secret vault
- Google Secret Manager / AWS Secrets Manager
- HashiCorp Vault / Infisical (self-hosted option)
- Holds: GitHub App pass, developers' app keys, sign-in signing keys. Storage keeps only references.

## 4. GitHub access
- GitHub App with read-only repository permissions
- Octokit
- GitHub webhooks
- git shallow + sparse clone of one chosen commit

## 5. Developer dashboard
- React 19
- Vite
- TanStack Router + TanStack Query
- Tailwind CSS 4
- shadcn/ui
- Monaco Editor (code view during review)

## 6. Request handler
- NestJS
- Fastify adapter
- OpenAPI 3.2 for our own API

## 7. Analysis worker — reading the repo
- Scalar OpenAPI parser (reads OpenAPI 3.2 / 3.1 / 3.0 and Swagger 2.0)
- TypeScript Compiler API / ts-morph (deep checks for TypeScript/JavaScript apps)
- tree-sitter (`web-tree-sitter`)
- ast-grep
- ripgrep
- gitleaks — strips secrets before any code reaches the AI **(new)**

## 8. Analysis worker — discovery agent (the only AI step)
- Claude API (Claude Opus 5.5 / Sonnet 5.5)
- Vercel AI SDK / Mastra
- Structured outputs (JSON Schema generated from Zod)
- Langfuse (agent traces)
- promptfoo (agent evaluations) **(new)**

## 9. Validator (fixed code, no AI)
- Ajv (JSON Schema validation)
- Zod
- ast-grep rules

## 10. Tool runtime (our MCP server)
- Official MCP TypeScript SDK v2 (`@modelcontextprotocol/server`)
- MCP spec 2026-07-28 (note: SDK v2 speaks the 2025-11-25 revision by default; opt in to 2026-07-28 explicitly)
- Streamable HTTP transport
- MCP Inspector (testing)

## 11. Sign-in service
- OAuth 2.1 + PKCE
- RFC 9728 Protected Resource Metadata
- RFC 8707 Resource Indicators
- WorkOS AuthKit / Auth0 / Descope
- `jose` (checking passes in the tool runtime)
- The tool runtime only checks passes; the sign-in service issues them.

## 12. Policies and access rules **(new)**
- Cedar / Cerbos

## 13. Calling the developer's app
- `undici`
- `Idempotency-Key` header (request ID)
- `rate-limiter-flexible`

## 14. Email
- Resend / Postmark
- React Email

## 15. Logs and monitoring
- OpenTelemetry
- Grafana stack (Loki, Tempo, Prometheus) / Datadog
- Sentry

## 16. Testing
- Vitest
- Playwright
- Testcontainers (real PostgreSQL in tests)

## 17. Deploy
- GitHub Actions (build, test, push images)
- OpenTofu / Terraform
- Google Cloud Run / AWS ECS Fargate (one container service per app; tool runtime runs 2+ copies)
- Load balancer + HTTPS certificate in front of the tool runtime at `https://mcp.<our-domain>`
- Managed PostgreSQL in the same region; vault and database on the private network only
- **Still to confirm:** which cloud (Google Cloud or AWS) and which region.

## 18. Legacy adapters (Phase 2, planned) **(new)**

Candidates only — none of these is a decision. Which adapter kind is built first depends on what the company actually runs (blueprint 16.7). Full detail: blueprint section 16.

- **Adapter base (every kind):** Node.js + TypeScript adapter template that publishes its own OpenAPI description — the same language as the rest of the platform
- **Old-style API (SOAP/XML):** `soap` (npm), `fast-xml-parser`
- **Database only:** Drizzle or Knex against a **restricted database role**; only predefined operations, never free-form queries
- **Screen or old web UI:** Playwright for web interfaces; desktop RPA tools to be evaluated later
- **Files and batches:** `ssh2-sftp-client` (SFTP), `csv-parse` (CSV)
- **Directory sign-in:** LDAP / Active Directory / SAML integration — **open question** (blueprint 16.7)
