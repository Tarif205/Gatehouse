# Tool runtime guide — how the MCP side works

As of 18 Dec 2026. Plain-language guide to the customer-facing half of the platform: what OpenAPI gives us, what happens from Publish to live, what the tool runtime is, and how it is built and deployed. Example throughout: **Sara** owns **HelpDesk** (a support-ticket app); **Alice** is a HelpDesk customer.

Items marked **(proposal)** go beyond what the blueprint (`01_Blueprint.md`) records and should be confirmed.

---

## 1. OpenAPI and GitHub: what each gives us

- **API:** the counter other programs order from. Each kind of order is an **operation**, written as an action word plus a path: `POST /tickets` (create), `GET /tickets` (list), `PATCH /tickets/881` (change).
- **OpenAPI description:** the app's machine-readable **menu** (`openapi.yaml` / `openapi.json`). For each operation it lists the address, what it does, the inputs it needs, what it returns, possible errors and how to prove who you are.
- **How menus are made:** usually generated from code by the framework (FastAPI automatically; NestJS with `@nestjs/swagger`; Spring Boot and ASP.NET add-ons; Express needs a library). Sometimes written by hand first (design-first). If none exists, rebuilt from code routes, a Postman collection or recorded traffic.
- **Where it lives:** a file in the repo (we read it directly), or served by the running app at `/openapi.json` (not in the repo — the developer gives us the file or address, or we use one of the blueprint's four fallbacks).
- **"The operation exists in the OpenAPI description"** means "this order is on the menu". Publish re-checks this so we never publish a tool for an operation the app no longer accepts.

**Why we also read the GitHub repo.** OpenAPI says what can be ordered; the code shows what really happens:
1. the menu usually lives in the repo, at one exact commit;
2. code shows side effects (emails, deletes, refunds) → risk and "needs confirmation";
3. code shows safety holes (e.g. no ownership check → blocking finding);
4. the validator needs real files and lines as evidence;
5. fallback when the menu is missing or wrong.

Deep code reading starts with TypeScript/JavaScript apps; other languages rely mainly on OpenAPI.

---

## 2. From approved proposal to live tools

Three separate moments:

| Moment | What happens | Code built or deployed? |
|---|---|---|
| **Once, before any app** | Our engineers build the tool runtime (Node.js + TypeScript + MCP SDK) and deploy it at `https://mcp.<our-domain>`. It runs 24/7. | Yes — the only time |
| **Sara clicks Publish** | Request handler re-checks approved records (Ajv for schemas, Scalar parser to confirm each operation still exists), saves them as a version and marks it **live** in PostgreSQL; notifies the runtime. App key was already stored in the vault during review (step ⑧). | No |
| **Next request to `…/helpdesk`** | The running runtime reads HelpDesk's live records, serves them as MCP tools, and calls HelpDesk's real API when a tool is used. | No |

Order of data from OpenAPI to live:
1. Analysis (worker step 3): parser reads the OpenAPI menu → list of operations.
2. Drafting (steps 4–5): agent copies **inputs (JSON Schema)** and **API operation** from the menu into a capability record, adds risk/confirmation; validator checks.
3. Proposal saved (⑥) → Sara reviews (⑧) → draft version saved → Publish (⑨) marks it live → runtime serves it → Sara gets the link (⑩).

OpenAPI is the **source** of inputs and operations; it is never written to and never turned into tools automatically. Only records Sara approves become tools.

---

## 3. The MCP link

- One main address for the whole platform, set up once: `https://mcp.<our-domain>` (domain → load balancer → tool runtime, with HTTPS).
- Each app's link = main address + its project **slug**: `https://mcp.<our-domain>/helpdesk`. Nothing is generated or deployed per app. **(proposal: slug reserved when the project is created)**
- On every request to `/:app` the runtime asks PostgreSQL: does this project exist? does it have a live version? The link "goes live" the moment the answer becomes yes. Re-publishing keeps the same link.

---

## 4. What the tool runtime is

- It is **our MCP server**: one of our five deployed apps (dashboard, request handler, analysis worker, sign-in service, tool runtime). Storage, vault and logging are rented cloud services.
- It is built from its own folder of our repo (`apps/tool-runtime`) into its own Docker image. It contains **only code** — our TypeScript, the MCP SDK, other libraries, Node.js. **No tool definitions are inside the image.**
- Tools live as **capability records in PostgreSQL**. At request time the runtime turns live records into MCP tool entries in memory.
- It has **one job**: serve published tools to customers' assistants (list, check, call the app, record). It uses no AI, never reads GitHub, never runs the developer's code. It depends on Storage, the sign-in service, the vault and logging.
- "Starting the MCP server" ≠ "tools live". The server is always on; which tools it offers depends on what is live in PostgreSQL.

---

## 5. Inside the tool runtime: three layers

```
Customer's assistant (Claude, ChatGPT…)
        │  MCP messages over Streamable HTTP
┌───────▼──────────────────── Tool runtime (one Node.js app) ─────────────┐
│ Layer 1 · MCP SDK          connection, MCP message format, `initialize` │
│ Layer 2 · Front door       server.ts: app from /:app, check the pass    │
│ Layer 3 · Handlers         List tools  │  Call a tool                   │
│                            (loader +   │  (five checks → call app →     │
│                             memory)    │   record)                      │
└────────────┬──────────────────┬─────────────┬───────────────┬───────────┘
     Sign-in service      PostgreSQL     Secret vault    Developer's app API
       (pass valid?)   (live records,    (app keys)       (real work)
                        access, records)
```

| MCP rule | Handled by |
|---|---|
| Streamable HTTP connection | Layer 1 (SDK) |
| `initialize` hello | Layer 1 (SDK) |
| Exact MCP message format in and out | Layer 1 (SDK) |
| Private tools: say where to sign in, check the pass | Layer 2 + sign-in service |
| `tools/list` (name, description, inputs per tool) | Layer 3 |
| `tools/call` (result or clear error) | Layer 3 |

**The SDK makes it speak MCP; our code decides what it says.** The agent sends MCP messages (JSON), not code; the SDK reads them and passes tool name + inputs to our TypeScript handlers.

**Streamable HTTP:** MCP's transport for remote servers. One address; each message is an HTTP POST; the server answers once or streams several messages. Run over HTTPS. (The other MCP transport, stdio, is for servers on the same computer.)

**Routes the runtime answers:**

| Route | Caller | Purpose |
|---|---|---|
| `/:app` (e.g. `/helpdesk`) | Assistants | All MCP messages |
| `/.well-known/oauth-protected-resource/{app}` (one for each link since slice 20) | Assistants before sign-in | Where to sign in (MCP authorization rules) |
| `/health` | Cloud provider | Liveness check |

---

## 6. Code layout and main file (sketch)

```
apps/tool-runtime/
├── src/
│   ├── server.ts          starts the MCP server; tools/list + tools/call handlers
│   ├── tool-loader.ts     loadLiveTools: live records from PostgreSQL, memory copy
│   ├── sign-in-check.ts   checkPass
│   ├── five-checks.ts     runFiveChecks
│   ├── app-caller.ts      builds and sends the request to the developer's app
│   ├── vault.ts           getAppKey
│   └── recorder.ts        saveActionRecord
├── package.json
├── tsconfig.json
└── Dockerfile
```

Simplified `server.ts` (shape only — the SDK's exact function names differ):

```ts
import { Server } from "@modelcontextprotocol/server";
import { loadLiveTools, checkPass, runFiveChecks, getAppKey, saveActionRecord } from "./helpers";

const server = new Server({ name: "tool-runtime", version: "1.0" });

server.onListTools(async (request) => {
  const app = request.appSlug;                    // "helpdesk", from the link
  const customer = await checkPass(request.pass); // Alice
  const records = await loadLiveTools(app);       // live records from PostgreSQL
  return records
    .filter((r) => r.allowedFor(customer))
    .map((r) => ({ name: r.toolName, description: r.description, inputSchema: r.inputSchema }));
});

server.onCallTool(async (request) => {
  const app = request.appSlug;
  const customer = await checkPass(request.pass);
  const record = (await loadLiveTools(app)).find((r) => r.toolName === request.toolName);
  await runFiveChecks(record, customer, request.inputs);   // any "no" → refusal

  const response = await fetch(record.apiAddress + record.apiPath, {   // .../tickets
    method: record.apiMethod,                                        // "POST"
    headers: {
      Authorization: "Bearer " + (await getAppKey(app)),   // app key from the vault
      "X-Customer-Id": customer.id,                         // example only — see open items
      "Idempotency-Key": request.requestId,                 // stops duplicates
    },
    body: JSON.stringify(request.inputs),
  });
  const result = await response.json();
  await saveActionRecord(app, customer, record, result);
  return result;
});

server.listen({ port: 8080 });
```

There is no `create_ticket` code anywhere: tool name, address, method and inputs all come from the record. The same code serves every app.

**Build order:** (1) Node.js + TypeScript project with the SDK → (2) one hard-coded "hello" tool, tested with MCP Inspector and Claude → (3) tools from PostgreSQL records → (4) sign-in check → (5) five checks → (6) calling the app → (7) recorder, logs, rate limits → (8) Vitest + Testcontainers + end-to-end (publish HelpDesk, connect Claude, create a ticket) → (9) Docker image, deploy.

---

## 7. Deployment

1. Docker image built by GitHub Actions on every change to our repo; tests run; image pushed to the cloud registry.
2. Cloud container service (Cloud Run / ECS Fargate) runs **2+ copies**; scales with traffic.
3. Load balancer with HTTPS certificate at `https://mcp.<our-domain>`.
4. Rolling updates: new copies start before old ones stop.
5. PostgreSQL and the vault reachable only on the private network; developer apps called over the internet.

Blueprint fixes: Docker, one cloud, one region. **Open:** which cloud and which region.

---

## 8. Proposals and open items from these explanations

- **(proposal)** Runtime keeps live tools in memory and refreshes on a `LISTEN/NOTIFY` "new version live" signal; access settings are still read fresh on every call (blueprint rule).
- **(proposal)** MCP link = main address + project slug, reserved at project creation; shown to the developer at ⑩.
- **(proposal)** Validator also checks inputs against the OpenAPI request schema and that records are complete (blueprint lists: valid inputs, identity not an input, links to real code).
- **Open:** exactly how the customer's identity is passed to the developer's app (header, user token, etc.) — per app, recorded in the capability record; not yet decided.
- **Open:** cloud provider and region.

---

## 9. Looking ahead: legacy adapters (Phase 2, planned)

Version 1 is API-first: the runtime calls the developer's existing HTTP API. Some companies run software with no usable HTTP API. The plan for those is a **legacy adapter** — a small program installed next to the legacy system that gives it a modern HTTP API and publishes an OpenAPI description, so our platform can treat it like any other app. Full detail: blueprint section 16.

**What this means for the runtime: almost nothing.** The adapter's whole purpose is to look like an ordinary app from the outside, so the tool loader, the pass check, the five checks, the request ID and the action record are all unchanged.

The one place it shows is `app-caller.ts`. **(proposal)** The capability record gains a **connection type** field — `http` today, `adapter` later — and `app-caller.ts` chooses how to call based on it. A record without the field means `http`, so nothing that exists today breaks.

**What to do about it now:** nothing, except keep `app-caller.ts` as one swappable piece with a single way in and a single way out, as section 6's code layout already shows it. Do not spread the details of calling HTTP through the handlers. Then adding `adapter` later is a new branch inside one file, not a change across the runtime.
