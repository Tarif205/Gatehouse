# Architecture diagram walkthrough — every box and connection

*As of 17 Dec 2026.* Companion to the blueprint (`docs/01_Blueprint.md`) and the diagrams in `diagrams/`.

## How to read the diagram

The full architecture diagram has 23 boxes, 7 groups and 45 arrows. They tell two stories: a developer turns their app into tools, then a customer uses those tools through an AI assistant. This walkthrough follows both stories in the order things happen, using the running example from the blueprint: **Sara** owns **HelpDesk**, a support-ticket app, and **Alice** is one of its customers.

- **Blue arrows** are the developer’s setup steps, numbered ① to ⑩ in the order they happen.
- **Green arrows** are the customer’s use steps, numbered C1 to C9 in the order they happen.
- **Dark grey arrows** are the steps inside the analysis worker, passing work from one step to the next.
- **Light grey dotted arrows** are logs and metrics. Every part reports to logs and monitoring in the background.
- **Dashed boxes** are someone else’s system. **Blue boxes** are ours. The **yellow box** is the only part that uses AI. The box with a **thick border** is the five checks, the heart of customer safety.
- **A double-headed arrow** means information flows both ways along it.

The connection numbers (#1 to #45) used below are only for this walkthrough, so you can find each arrow in the table at the end.

## Every box in the diagram

The diagram has two people, five outside systems and our platform in the middle. Our platform holds 8 containers, and two of them are drawn opened up: the analysis worker shows its 6 steps and the tool runtime shows its 3 parts.

| Box | Where it sits | What it is, in one line |
|---|---|---|
| Developer | Person, top | Sara, who owns HelpDesk and turns it into tools |
| Customer | Person, right | Alice, who uses HelpDesk through her AI assistant |
| GitHub | Outside system | Where HelpDesk’s code lives; we only read it |
| AI model provider | Outside system | The AI model the discovery agent asks for judgment |
| Email service | Outside system | Sends notices, such as “your proposal is ready” |
| Customer’s agent app | Outside system | Claude, ChatGPT or similar, which Alice talks to |
| App’s own login | Outside system, inside “Developer’s running app” | HelpDesk’s existing login page; proves who Alice is |
| App’s HTTP API | Outside system, inside “Developer’s running app” | HelpDesk’s real API; its data and business rules live here |
| Developer dashboard | Developer-facing containers | The website Sara uses: setup, review, access settings, publish |
| Request handler | Developer-facing containers | Our API behind the dashboard; creates jobs, saves decisions, publishes |
| Storage | Shared containers | Our database; every record we keep (jobs, proposals, versions, access, action records) |
| Secret vault | Shared containers | Locked store for secrets: the GitHub pass, app keys, sign-in keys |
| Logs and monitoring | Shared containers | Collects logs, metrics and alerts from every part |
| 1. Job runner | Analysis worker | Picks up a job, marks it running, saves progress, enforces time and cost limits |
| 2. Code fetcher | Analysis worker | Downloads one chosen version of the code from GitHub |
| 3. API and code reader | Analysis worker | Reads the OpenAPI description and, for TypeScript/JS, the code; never runs it |
| 4. Discovery agent (AI) | Analysis worker | The only AI step; drafts a capability record for each candidate action |
| 5. Validator | Analysis worker | Checks every draft; sends problems back to the agent |
| 6. Proposal writer | Analysis worker | Saves the proposal and findings; marks the job ready for review |
| MCP endpoint | Tool runtime | The MCP link Alice’s assistant connects to; lists and receives tool calls |
| Five checks | Tool runtime | Pass valid, tool live, allowed now, inputs correct, confirmation if needed |
| Call the app and record | Tool runtime | Calls HelpDesk as Alice, returns the result, saves an action record |
| Sign-in service | Customer-facing containers | Sends Alice to HelpDesk’s login and issues her pass |

The 7 groups are: our platform; developer-facing containers; shared containers; customer-facing containers; the analysis worker; the tool runtime; and the developer’s running app (an outside system with two parts: its login and its API).

## Part 1: The developer side, one arrow at a time

Sara turns HelpDesk into tools in 28 steps. Some arrows are used more than once; each time, the step says so.

**Step 1 · Arrow #1 · Developer → GitHub**  
Label: “① grant read-only access to one repo”  
The **Developer** is Sara, the person who owns HelpDesk. **GitHub** is the outside service where HelpDesk’s code lives. Sara installs our GitHub App on the HelpDesk repo with read-only permission, so our platform can read that one repo and change nothing.

**Step 2 · Arrow #2 · Developer → Developer dashboard**  
Label: “uses: ② analyze · ⑧ review + access · ⑨ publish”  
The **Developer dashboard** is our website for developers. Sara opens it, adds her project and clicks “Analyze” (②).

**Step 3 · Arrow #3 · Developer dashboard → Request handler**  
Label: “calls”  
The **Request handler** is our API service behind the dashboard; it does the real work for every button. The dashboard sends it Sara’s analysis request.

**Step 4 · Arrow #5 · Request handler → Storage**  
Label: “② save job first …”  
**Storage** is our database, where every record lives. The request handler saves a job record, job #12, before doing anything else. If anything crashes later, the job is still on record.

**Step 5 · Arrow #4 · Request handler → Developer dashboard**  
Label: “⑤ accepted, job #12 …”  
The request handler answers at once: “accepted, job #12”. Sara does not wait for the slow analysis; she can close the page.

**Step 6 · Arrow #9 · Storage → 1. Job runner**  
Label: “hand over: worker claims the submitted job (#13 after a fix)”  
The **Analysis worker** is a background program with six steps; the **Job runner** is its first step. It watches storage for submitted jobs and claims job #12. Work is handed over through storage, not by a direct message.

**Step 7 · Arrow #10 · 1. Job runner → Storage**  
Label: “job status, saved progress”  
The job runner marks job #12 as “running” and saves progress as it goes. If the worker crashes it resumes from that point, and it stops the job if time or cost limits are reached.

**Step 8 · Arrow #11 · 1. Job runner → 2. Code fetcher**  
The job moves to the **Code fetcher**, the worker step that downloads code.

**Step 9 · Arrow #17 · Secret vault → 2. Code fetcher**  
Label: “GitHub pass”  
The **Secret vault** is our locked store for secrets. The code fetcher takes the GitHub pass from it; secrets never sit in normal storage.

**Step 10 · Arrow #18 · 2. Code fetcher → GitHub**  
Label: “③ ask for code (one version)”  
Using the pass, the code fetcher asks GitHub for one chosen version of HelpDesk’s code, so the analysis always matches a known version.

**Step 11 · Arrow #19 · GitHub → 2. Code fetcher**  
Label: “④ code, or denied”  
GitHub sends the code. If Sara has removed our access, GitHub answers “denied” and job #12 becomes “waiting for permission”.

**Step 12 · Arrow #12 · 2. Code fetcher → 3. API and code reader**  
Label: none (the next worker step)  
The code moves to the **API and code reader**. It reads HelpDesk’s OpenAPI description and lists every operation, such as `POST /tickets`; for TypeScript/JS apps it also reads the code. It never runs the code.

**Step 13 · Arrow #13 · 3. API and code reader → 4. Discovery agent**  
Label: none (the next worker step)  
The list of operations becomes the work list for the **Discovery agent**, the only step that uses AI. It works through the list one candidate at a time.

**Step 14 · Arrow #20 · 4. Discovery agent ↔ AI model provider**  
Label: “AI judgment (step 4 only)”  
The **AI model provider** is the outside AI service. For each candidate, the agent asks it what the action does, what it changes, how risky it is and whether it fits Sara’s policies. The answer becomes a draft capability record; the AI only drafts, it never decides.

**Step 15 · Arrow #14 · 4. Discovery agent → 5. Validator**  
Each draft goes to the **Validator**, a fixed (non-AI) step that checks it: inputs valid, identity not an input, links to real code.

**What the validator actually does.** The discovery agent uses AI, and AI can make mistakes. The validator is plain, fixed code (no AI) that checks every draft capability record before it can reach Sara. It runs the same checks every time:

1. **Inputs are valid.** The draft’s inputs must be proper JSON Schema and match what HelpDesk’s API actually accepts for that operation in the OpenAPI description. For “create a support ticket”, `title` and `description` must be there with the right types.
2. **Identity is not an input.** No input may let the AI assistant say who the customer is, such as `user_id`, `customer_id` or `email`. Who the customer is must come only from their sign-in pass. If an assistant could fill in `customer_id`, Alice could act as Bob.
3. **Links to real code.** Every piece of evidence the agent cites must exist in the code version that was fetched: the file and lines are real, and the API operation (for example `POST /tickets`) is really in the OpenAPI description. This stops the agent from inventing things.
4. **The record is complete.** Every required field is filled, and anything the agent wasn’t sure of is marked “unknown” rather than guessed.

What happens next depends on the result:

- **All checks pass:** the draft goes to the proposal writer (step 17).
- **A check fails:** the draft goes back to the agent with the exact problem, for example “`customer_id` is an input; identity must come from the pass”. The agent fixes it and sends it again (step 16).
- **Still failing after the limited tries:** the draft is saved with a blocking finding, so Sara sees the problem in her review and cannot approve that tool as it stands.

The validator checks that a draft is correct and safe in form. It does not decide whether a tool should exist; that is Sara’s decision in review.

**Step 16 · Arrow #16 · 5. Validator → 4. Discovery agent**  
Label: “problems: fix (limited tries)”  
If a draft has problems it goes back to the agent to fix. Tries are limited, so it cannot loop forever.

**Step 17 · Arrow #15 · 5. Validator → 6. Proposal writer**  
Label: none (the next worker step)  
Drafts that pass, plus any findings, go to the **Proposal writer**, the last worker step.

**Step 18 · Arrow #21 · 6. Proposal writer → Storage**  
Label: “⑥ proposal saved; job ready for review”  
The proposal and its findings are saved, and job #12 becomes “ready for review”. The worker is done.

**Step 19 · Arrow #8 · Request handler → Email service**  
Label: “proposal ready / access lost (optional)”  
The **Email service** is an outside service that sends emails. The platform can email Sara that her proposal is ready (or that GitHub access was lost), so she doesn’t have to keep checking.

**Step 20 · Arrow #6 · Storage → Request handler**  
Label: “⑦ read proposal”  
Sara opens the dashboard. The request handler reads job #12’s proposal from storage.

**Step 21 · Arrow #4 again · Request handler → Developer dashboard**  
Label: “… ⑦ proposal …”  
The proposal appears on Sara’s screen: each proposed tool, what it does, and any findings such as “no ownership check”.

**Step 22 · Arrows #2 and #3 again · Developer → Developer dashboard → Request handler**  
Label: “⑧ review + access”  
For each tool Sara chooses approve, reject or “fix first”, and sets who may use it. “Fix first” means she fixes her code and a new job (#13) is handed over the same way as step 6.

**Step 23 · Arrow #7 · Request handler → Secret vault**  
Label: “⑧ write app keys”  
Sara gives the key our platform will use to call HelpDesk’s API. The request handler stores it in the vault.

**Step 24 · Arrow #5 again · Request handler → Storage**  
Label: “… ⑧ save draft version …”  
Sara’s decisions and access settings are saved as a draft version. Nothing is live yet.

**Step 25 · Arrows #2 and #3 again · Developer → Developer dashboard → Request handler**  
Label: “⑨ publish”  
Sara clicks Publish. The request handler runs the publish checks.

**Step 26 · Arrow #5 again · Request handler → Storage**  
Label: “… ⑨ mark version live”  
The checks pass and the draft version is marked live.

**Step 27 · Arrow #22 · Storage → MCP endpoint**  
Label: “⑨ live version loaded”  
The **Tool runtime** is our MCP service (no AI); the **MCP endpoint** is its front door. It loads the live version, so HelpDesk’s approved tools are now served at HelpDesk’s own MCP link.

**Step 28 · Arrow #4 again · Request handler → Developer dashboard**  
Label: “… ⑩ MCP link”  
Sara receives the MCP link and can share it with her customers. The developer side is finished, and the customer side can begin.

## How the MCP is built after the proposal

We never generate code or start a new server for each app. One shared tool runtime, built once with the official MCP TypeScript SDK, reads each app’s approved capability records and serves them as MCP tools. Publishing a new app only adds records.

### 1. What the approved capability record holds

Each tool Sara approves is stored as one capability record in Storage. The analysis worker filled most of it from HelpDesk’s OpenAPI description; Sara’s review added the rest.

| Field | Example for “create a support ticket” | Where it comes from |
|---|---|---|
| Tool name and description | `create_ticket`, “Create a support ticket for the signed-in customer” | Discovery agent, checked by Sara |
| Inputs (JSON Schema) | `title` (text, required), `description` (text, required) | The request body schema in OpenAPI |
| API operation | `POST /tickets` on HelpDesk’s API address | The operation in OpenAPI |
| How the customer’s identity is passed | Taken from Alice’s pass, never an input | Discovery agent, checked by the validator |
| Effect and risk | Creates a record; low risk | Discovery agent |
| Needs confirmation | No | Sara’s review |
| Safe to repeat | No, so a request ID stops duplicates | Discovery agent, checked by Sara |
| Who may use it | All signed-in HelpDesk customers | Sara’s access settings |

The OpenAPI description is the source of the inputs and the API operation. It is not turned into MCP tools automatically: only records Sara approved become tools.

### 2. What happens when Sara clicks Publish

1. The request handler (NestJS) checks every approved record: its input schema is valid JSON Schema (checked with Ajv), identity is not an input, and its API operation still exists in that version of the OpenAPI description (read with the Scalar OpenAPI parser).
2. It saves the records as one version in Storage (PostgreSQL) and marks it live. The app key Sara gave is already in the Secret vault.
3. The tool runtime loads the live version. HelpDesk now has its own MCP link, for example `https://mcp.<our-domain>/helpdesk`.

### 3. How the tool runtime turns records into MCP tools

The tool runtime is one Node.js service written in TypeScript with the official **MCP TypeScript SDK** (`@modelcontextprotocol/server`), using the **Streamable HTTP** transport, so agent apps reach it over normal HTTPS.

1. A request arrives at an app’s link. The runtime finds which app it is from the link and loads that app’s live version.
2. **Sign-in check.** Following the MCP authorization rules, the runtime acts as an OAuth 2.1 resource server. It tells agent apps where to sign in (our sign-in service), and checks each customer’s pass (a signed token, verified with the `jose` library) is valid and issued for this app’s link.
3. **`tools/list`.** The runtime builds the tool list from the live capability records, filtered by the customer’s access settings. Each record becomes one MCP tool entry:

```json
{
  "name": "create_ticket",
  "description": "Create a support ticket for the signed-in customer",
  "inputSchema": {
    "type": "object",
    "properties": {
      "title": { "type": "string" },
      "description": { "type": "string" }
    },
    "required": ["title", "description"]
  },
  "annotations": { "readOnlyHint": false, "idempotentHint": false }
}
```

4. **`tools/call`.** When the agent app calls a tool, the runtime runs the five checks. Check 4 validates the inputs against the record’s input schema (Ajv or Zod).

### 4. How a tool call becomes a real API call

The capability record says exactly which HelpDesk API operation to call, so no AI is needed here.

1. **Build the request.** From the record: method `POST`, address = HelpDesk’s API address + `/tickets`, body = the checked inputs (`title`, `description`).
2. **Add who and how.** The customer’s identity comes from Alice’s pass, passed the way the record specifies. The app key comes from the Secret vault. The request ID goes in an `Idempotency-Key` header, so a repeat never creates a second ticket.
3. **Send it** with Node’s HTTP client (`undici`), with a timeout and rate limits.
4. **Return the result.** HelpDesk’s answer (“ticket #881 created”) becomes the MCP tool result. If HelpDesk refuses, the agent app gets a clear error instead.
5. **Record it.** An action record and the request ID are saved in Storage, and logs go to OpenTelemetry.

### 5. Which tool does each part

| Part | Tool, library or standard |
|---|---|
| Reading the app’s API | OpenAPI description, Scalar OpenAPI parser |
| Tool inputs | JSON Schema; Ajv / Zod to validate |
| Saving records and versions | PostgreSQL, Drizzle ORM |
| Publishing | NestJS request handler |
| Serving MCP | Official MCP TypeScript SDK (`@modelcontextprotocol/server`), Streamable HTTP, Node.js |
| Customer sign-in | OAuth 2.1 sign-in service; passes checked with `jose` |
| App keys | Secret vault (managed secret store) |
| Calling the app | `undici`, `Idempotency-Key` header |
| Logs | OpenTelemetry |
| Testing the MCP | MCP Inspector |

## Part 2: The customer side, one arrow at a time

Alice uses HelpDesk through her assistant in 24 more steps (29 to 52): she signs in once, sees her tools, then creates a ticket. Some arrows are used more than once; each time, the step says so.

**Step 29 · Arrow #23 · Customer → Customer’s agent app**  
Label: “C1 adds the MCP link · asks for actions”  
The **Customer** is Alice, an existing HelpDesk user. The **Customer’s agent app** is the outside AI assistant she talks to, such as Claude or ChatGPT. Alice adds HelpDesk’s MCP link to it.

**Step 30 · Arrow #24 · Customer’s agent app → MCP endpoint**  
Label: “C2 connect …”  
The assistant connects to the **MCP endpoint**, the front door of our **Tool runtime**. It has no pass yet.

**Step 31 · Arrow #25 · MCP endpoint → Customer’s agent app**  
Label: “C2 sign in first …”  
The tool runtime answers “these tools are private, sign in first”. Nothing is shown to someone who has not signed in.

**Step 32 · Arrow #26 · Customer’s agent app → Sign-in service**  
Label: “C3 sign in”  
The **Sign-in service** is our container that handles customer sign-in and issues passes. The assistant sends Alice to it.

**Step 33 · Arrow #27 · Sign-in service → App’s own login**  
Label: “C3 app login”  
The **Developer’s running app** is the live HelpDesk system, drawn as two parts; **App’s own login** is HelpDesk’s existing login page. Our sign-in service sends Alice there, and she signs in with her normal HelpDesk account and approves access. We never see her password.

**Step 34 · Arrow #28 · App’s own login → Sign-in service**  
Label: “C3 confirms: this is Alice”  
HelpDesk tells our sign-in service that this really is Alice.

**Step 35 · Arrow #29 · Sign-in service → Customer’s agent app**  
Label: “C4 pass (no password inside)”  
The sign-in service gives the assistant Alice’s pass: a token that says who she is and is valid only for HelpDesk’s link. It holds no password and can be cancelled at any time.

**Step 36 · Arrow #30 · Sign-in service → Storage**  
Label: “connection records”  
The sign-in service records the connection (Alice and her pass) in **Storage**, so it can be checked or cancelled later.

**Step 37 · Arrow #24 again · Customer’s agent app → MCP endpoint**  
Label: “… C5 tools/list … with the pass”  
Now signed in, the assistant asks “which tools can Alice use?” and sends her pass with the request.

**Step 38 · Arrow #31 · MCP endpoint → Five checks**  
Label: none (every request goes here)  
The **Five checks** box is the part of the tool runtime that checks every request before anything else happens.

**Step 39 · Arrow #32 · Five checks → Sign-in service**  
Label: “C5 / C6 pass valid?”  
Check 1: is Alice’s pass real, not expired and not cancelled? The runtime asks the sign-in service.

**Step 40 · Arrow #33 · Five checks → Storage**  
Label: “C5 live tools + access, read fresh”  
The runtime reads HelpDesk’s live tools and Alice’s current access settings from storage, fresh every time.

**Step 41 · Arrow #25 again · MCP endpoint → Customer’s agent app**  
Label: “… C5 tool list …”  
The assistant receives the list of tools Alice is allowed to use, for example “create a support ticket”. Tools she isn’t allowed to use are not shown.

**Step 42 · Arrow #23 again · Customer → Customer’s agent app**  
Label: “… asks for actions”  
Alice types: “open a ticket about my late refund”. The assistant picks the “create a support ticket” tool.

**Step 43 · Arrow #24 again · Customer’s agent app → MCP endpoint**  
Label: “… C6 tools/call, with the pass”  
The assistant calls the tool with the ticket’s title and description, plus Alice’s pass.

**Step 44 · Arrow #31 again · MCP endpoint → Five checks**  
Label: none (every request goes here)  
The call goes straight to the five checks.

**Step 45 · Arrow #32 again · Five checks → Sign-in service**  
Label: “C5 / C6 pass valid?”  
Check 1 again: is the pass still valid right now?

**Step 46 · Arrow #33 again · Five checks → Storage**  
Label: “C5 live tools + access, read fresh”  
Check 2: is this tool in HelpDesk’s live version? Check 3: is Alice allowed to use it right now? If Sara removed Alice’s access a minute ago, this check refuses. Checks 4 and 5 happen inside the box: the inputs must be correct, with Alice’s identity taken from her pass and never from what the assistant typed; and if the tool needs confirmation, Alice is asked first.

**Step 47 · Arrow #34 · Five checks → Call the app and record**  
Label: “all checks pass”  
All five checks passed, so the call moves to **Call the app and record**, the part of the tool runtime that talks to HelpDesk. If any check had said no, the call would have stopped with a clear refusal and HelpDesk would never have been called.

**Step 48 · Arrow #35 · Secret vault → Call the app and record**  
Label: “C7 app key”  
The runtime takes HelpDesk’s app key from the **Secret vault**, the key Sara stored in step 23.

**Step 49 · Arrow #36 · Call the app and record → App’s HTTP API**  
Label: “C7 act as the customer”  
**App’s HTTP API** is HelpDesk’s real API, where its data and business rules live. The runtime calls `POST /tickets` there as Alice.

**Step 50 · Arrow #37 · App’s HTTP API → Call the app and record**  
Label: “C8 result (app applies its own rules)”  
HelpDesk applies its own rules and creates the ticket, then returns the real result: “ticket #881 created”.

**Step 51 · Arrow #38 · Call the app and record → Storage**  
Label: “C9 action record + request ID”  
The runtime saves an action record (Alice created ticket #881, and when) and the request ID. If the same request arrives again, for example after a lost answer, the saved answer is returned instead of creating a second ticket.

**Step 52 · Arrow #25 again · MCP endpoint → Customer’s agent app**  
Label: “… C8 real result”  
The result goes back to the assistant, which tells Alice: “Ticket #881 has been created.” The customer side is complete.

## Part 3: Running in the background

Seven light grey dotted arrows are not steps in either story; they run all the time, during every step above. All are labelled “logs, metrics” and all end at **Logs and monitoring**, our container that collects logs, metrics and alerts from every part.

**Arrow #39 · Developer dashboard → Logs and monitoring**  
Label: “logs, metrics”  
Page loads and errors on Sara’s screens.

**Arrow #40 · Request handler → Logs and monitoring**  
Label: “logs, metrics”  
Every request Sara makes: jobs created, reviews saved, versions published.

**Arrow #41 · 1. Job runner → Logs and monitoring**  
Label: “logs, metrics”  
Reports for the whole analysis worker: how long each job took, its AI cost, and failures such as “GitHub denied”.

**Arrow #42 · Sign-in service → Logs and monitoring**  
Label: “logs, metrics”  
Sign-ins, passes issued and passes cancelled.

**Arrow #43 · Call the app and record → Logs and monitoring**  
Label: “logs, metrics”  
Reports for the whole tool runtime: every tool call, its result, refusals and errors from the developer’s app.

**Arrow #44 · Storage → Logs and monitoring**  
Label: “logs, metrics”  
Database health: speed, size and errors.

**Arrow #45 · Secret vault → Logs and monitoring**  
Label: “logs, metrics”  
Which part read which secret, and when; never the secret itself.

Together these let the team spot anything slow or failing and follow one customer request through every part by its request ID.

## All 45 connections at a glance

Use this table to look up any arrow in the diagram by the two boxes it joins. Rows are numbered #1 to #45, the same numbers used above.

| # | From | To | Label in the diagram | Journey |
|---|---|---|---|---|
| 1 | Developer | GitHub | ① grant read-only access to one repo | Developer |
| 2 | Developer | Developer dashboard | uses: ② analyze · ⑧ review + access · ⑨ publish | Developer |
| 3 | Developer dashboard | Request handler | calls | Developer |
| 4 | Request handler | Developer dashboard | ⑤ accepted, job #12 · ⑦ proposal · ⑩ MCP link | Developer |
| 5 | Request handler | Storage | ② save job first · ⑧ save draft version · ⑨ mark version live | Developer |
| 6 | Storage | Request handler | ⑦ read proposal | Developer |
| 7 | Request handler | Secret vault | ⑧ write app keys | Developer |
| 8 | Request handler | Email service | proposal ready / access lost (optional) | Developer |
| 9 | Storage | 1. Job runner | hand over: worker claims the submitted job (#13 after a fix) | Developer |
| 10 | 1. Job runner | Storage | job status, saved progress | Inside worker |
| 11 | 1. Job runner | 2. Code fetcher | (next step) | Inside worker |
| 12 | 2. Code fetcher | 3. API and code reader | (next step) | Inside worker |
| 13 | 3. API and code reader | 4. Discovery agent | (next step) | Inside worker |
| 14 | 4. Discovery agent | 5. Validator | (next step) | Inside worker |
| 15 | 5. Validator | 6. Proposal writer | (next step) | Inside worker |
| 16 | 5. Validator | 4. Discovery agent | problems: fix (limited tries) | Inside worker |
| 17 | Secret vault | 2. Code fetcher | GitHub pass | Developer |
| 18 | 2. Code fetcher | GitHub | ③ ask for code (one version) | Developer |
| 19 | GitHub | 2. Code fetcher | ④ code, or denied | Developer |
| 20 | 4. Discovery agent | AI model provider (both ways) | AI judgment (step 4 only) | Developer |
| 21 | 6. Proposal writer | Storage | ⑥ proposal saved; job ready for review | Developer |
| 22 | Storage | MCP endpoint | ⑨ live version loaded | Developer → Customer hand-over |
| 23 | Customer | Customer’s agent app | C1 adds the MCP link · asks for actions | Customer |
| 24 | Customer’s agent app | MCP endpoint | C2 connect · C5 tools/list · C6 tools/call, with the pass | Customer |
| 25 | MCP endpoint | Customer’s agent app | C2 sign in first · C5 tool list · C8 real result | Customer |
| 26 | Customer’s agent app | Sign-in service | C3 sign in | Customer |
| 27 | Sign-in service | App’s own login | C3 app login | Customer |
| 28 | App’s own login | Sign-in service | C3 confirms: this is Alice | Customer |
| 29 | Sign-in service | Customer’s agent app | C4 pass (no password inside) | Customer |
| 30 | Sign-in service | Storage | connection records | Customer |
| 31 | MCP endpoint | Five checks | (every call) | Customer |
| 32 | Five checks | Sign-in service | C5 / C6 pass valid? | Customer |
| 33 | Five checks | Storage | C5 live tools + access, read fresh | Customer |
| 34 | Five checks | Call the app and record | all checks pass | Customer |
| 35 | Secret vault | Call the app and record | C7 app key | Customer |
| 36 | Call the app and record | App’s HTTP API | C7 act as the customer | Customer |
| 37 | App’s HTTP API | Call the app and record | C8 result (app applies its own rules) | Customer |
| 38 | Call the app and record | Storage | C9 action record + request ID | Customer |
| 39 | Developer dashboard | Logs and monitoring | logs, metrics | Background |
| 40 | Request handler | Logs and monitoring | logs, metrics | Background |
| 41 | 1. Job runner | Logs and monitoring | logs, metrics | Background |
| 42 | Sign-in service | Logs and monitoring | logs, metrics | Background |
| 43 | Call the app and record | Logs and monitoring | logs, metrics | Background |
| 44 | Storage | Logs and monitoring | logs, metrics | Background |
| 45 | Secret vault | Logs and monitoring | logs, metrics | Background |
