# Agent-Ready MCP Platform

Turns a developer's **existing app** into **permission-checked MCP tools** that their
customers use through AI assistants, under each customer's own identity.

- **Developer side:** connect the repo (read-only) → analysis proposes tools → review, set
  access, publish → get an MCP link.
- **Customer side:** add the link to an assistant → sign in with the app's own login →
  every tool call passes five checks → the platform calls the app's real API as that customer.

The platform is **service-agnostic**. What differs per app is data in a *capability record*,
never code: one shared tool runtime serves support desks, shops, CRMs and ERPs alike.

**Status:** architecture complete; **slices 1-6, 7a and 7b built and verified**. See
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
apps/request-handler   the developer's side: the access write path and publishing
apps/customer-sign-in  where a customer lets their AI assistant use an app, and signs in at that app
packages/shared        the capability record's shape - the one definition both sides agree on
fixtures/              DEV-ONLY test scenery. Never shipped, never deployed.
  helpdesk             a stand-in for "the developer's running app"
  dev-pass             mints a test pass for the automated tests. The product refuses it (slice 20)
```

`fixtures/` sits **outside** `apps/` on purpose: `apps/*` are the product's containers, and
a fixture must never look like a ninth one. Each fixture is `private`, refuses to run when
`NODE_ENV=production`, and a test asserts nothing in `apps/` or `packages/` imports it.

---

## Running it locally

Requires Node (22 works; the stack targets 26 LTS), pnpm and Docker.

```bash
pnpm install
cp .env.example .env          # then fill in the values; each has a note
pnpm accounts:setup           # PostgreSQL on 5433, and Keycloak on 8422, where people sign in
pnpm db:push                  # create slice 1's tables
pnpm seed                     # one project, one live version, one tool, access rows
```

To see the whole demo with one command, then open `http://127.0.0.1:5173/login`:

```bash
pnpm start:demo               # tables, all programs below, the demo assistants and the dashboard
```

After a restart of the computer, start the two Docker containers first:
`docker start gatehouse-postgres-1 gatehouse-keycloak-1`.

### Signing in

Developers sign in on the website, and each one sees only their own projects. The accounts are in Keycloak, a free
sign-in service that runs in Docker on your computer (a download of 265 MB, and up to 900 MB of memory).
`pnpm accounts:setup` makes it once. Run again, it changes no password and deletes nothing.

| Account | Who | Password in `.env` |
|---|---|---|
| `sara`, `omar` | Developers. They sign in on the Gatehouse website | `SARA_PASSWORD`, `OMAR_PASSWORD` |
| `alice`, `bob` | Customers of the HelpDesk demo app, in a separate list. They **cannot** sign in to Gatehouse | `ALICE_PASSWORD`, `BOB_PASSWORD` |

Projects from before there was a sign-in, and the sample apps, have no owner, so nobody sees them. Sign in once, then give
them to that account and reload the page:

```bash
pnpm projects:give sara       # only projects without an owner. Nothing is taken from anybody
```

A sign-in lasts 8 hours. The setup is for your own computer. It is not ready for a server on the internet.

To try an analysis on something other than HelpDesk, add five small sample apps (Express, Fastify, NestJS, Next.js, and Koa,
which cannot be read yet) to the local database. They appear under **Your projects**:

```bash
pnpm samples                  # adds what is missing, changes nothing else
pnpm projects:give sara       # so that she sees them
```

To analyze a repository on GitHub, see [Connecting GitHub](#connecting-github).

Or start the programs yourself, each in its own terminal:

```bash
pnpm dev:helpdesk             # the fixture app        -> http://localhost:4001
pnpm dev:runtime              # the tool runtime       -> http://localhost:8420
pnpm dev:access               # the request handler    -> http://localhost:8421
pnpm dev:sign-in              # the customers' sign-in -> http://localhost:8423
pnpm dev:worker               # runs analyses started from the dashboard (free models only)
```

### Connecting an AI assistant

A customer needs only the MCP link. Each customer signs in with the account they already have at the app, on the app's
own login page. Gatehouse never sees the password. In Claude Code:

```bash
claude mcp add --transport http helpdesk http://localhost:8420/helpdesk
```

Then start `claude`, type `/mcp`, choose **helpdesk** and **Authenticate**. The browser opens:

1. Gatehouse asks "Claude Code wants to use HelpDesk for you". Click **Allow** only if you started it yourself.
2. HelpDesk's login page opens. For the demo, sign in as `alice` with `ALICE_PASSWORD` from `.env`.
3. Claude Code is connected. It renews its pass by itself for 30 days, and then asks again.

Signing in gives no tool: what a customer may use is decided on **Access control**. The connected assistants are listed
there too, and the developer can end each one.

If HelpDesk's page already shows the name of somebody else, click the round arrow next to it.

### Your own app's login

Any login that supports OpenID Connect should work, such as Auth0, Okta or Microsoft Entra. So far it was tried with Keycloak.

1. At your login service, add an application (a "web application"). Its return address is shown in **Project settings →
   Your customers' sign-in**. On this computer it is `http://localhost:8423/signed-in`.
2. If you get a client secret, put it in `.env` under the name shown there, such as `LOGIN_SECRET_MY_SHOP`, and restart.
3. In Project settings, enter the login address, the client ID, and the field with the customer's ID.

**That ID must never change or be reused for somebody else,** and it must be the ID your app uses. An email address or a
name is refused. A change of the login ends every connected assistant.

`pnpm accounts:setup` does all of this for HelpDesk. **If you made the accounts before slice 20, run it once more.**

### Connecting GitHub

Gatehouse reads code through a GitHub App that you own. It is free, it can only read, and it sees only the repositories
you choose. You make it once, for all your projects.

1. On GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub App**
   (<https://github.com/settings/apps/new>).
2. **GitHub App name**: anything nobody else uses, such as `gatehouse-yourname`. **Homepage URL**: any address, such as
   `http://localhost:5173`. Then, exactly as here:
   - **Callback URL**: `http://127.0.0.1:5173/auth/github/callback`
   - **Setup URL** (under Post installation): `http://127.0.0.1:5173/auth/github/connect`, and tick **Redirect on
     update**.
   - Leave **Request user authorization (OAuth) during installation** unticked.
3. Under **Webhook**, untick **Active**.
4. Under **Permissions → Repository permissions**, set **Contents** to **Read-only**. GitHub sets **Metadata** to
   Read-only by itself. Leave everything else alone: Gatehouse refuses an app that may do more.
5. Leave **Only on this account** chosen, and click **Create GitHub App**.
6. Note the **App ID** near the top of the next page. Further down, click **Generate a private key**. A `.pem` file is
   downloaded.
7. In the Gatehouse folder, run this with your own number and file. It asks GitHub whether they work and writes them to
   `.env`. The key is never shown.

   ```bash
   pnpm github:key 123456 "C:\Users\you\Downloads\gatehouse-yourname.private-key.pem"
   ```

8. On the same GitHub page, click **Generate a new client secret** and copy it. Then run `pnpm github:secret` and paste it.
   It stays invisible, is checked with GitHub, and is written to `.env`.
9. Stop and start Gatehouse and the worker again, and delete the `.pem` file.

Have you made the app before slice 19? Then add the two addresses of step 2 to it (**Edit** next to the app on
<https://github.com/settings/apps>), and do step 8 and 9.

Then open **Your projects**, make a new project, and click **Connect GitHub** under **Project settings → Your code**. On
GitHub you click **Authorize**. If the app has no repository of yours yet, click **Choose repositories on GitHub**, choose
**Only select repositories**, pick one, and click **Install**. GitHub leads you back, and you pick the repository.

- You see only repositories where you are an **admin**. GitHub is asked that again before each analysis.
- Every developer connects their own GitHub account. Nobody sees or uses the repositories of another.
- Gatehouse keeps the number and name of your account and that list. It keeps no password and no pass: the one from
  GitHub is used once and ended.
- While the app is on **Only on this account**, only you can install it. That is right until Gatehouse is online.

Each project reads one repository. Before the code of another one is sent to an AI service, you are asked again.

To take the permission away, open **Settings → Applications** on GitHub and uninstall the app, or remove the repository.

### Ports

| Port | What | Override with |
|---|---|---|
| **8420** | Tool runtime (MCP endpoint) | `PORT`, or `TOOL_RUNTIME_PORT` |
| **8421** | Request handler (access + publishing) | `PORT`, or `REQUEST_HANDLER_PORT` |
| 4001 | HelpDesk fixture | `HELPDESK_PORT` |
| 4003 | Demo assistants (dev only) | `DEMO_ASSISTANT_PORT` |
| 5173 | Dashboard | |
| **8423** | Customer sign-in, for the MCP links | `PORT`, or `CUSTOMER_SIGN_IN_PORT` |
| 8422 | Keycloak, where people sign in (local only) | |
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

131 tests: **108 acceptance** (the observable outcomes of slices 1-6, 7a, 7b and of the
identity work), **18 architecture** (7 for the tool runtime, 11 for the analysis worker) and
**5 covering port selection and its error messages**.

**No automated test calls a model.** Slice 7b's tests run on recorded answers through the AI
SDK's own test double, so `pnpm test` stays free, offline and deterministic — a provider
having a bad afternoon can never turn this suite red. An architecture test fails if any test
file ever builds a real provider.

That is also the limit of what they prove. They show what we *send* (evidence framed as
untrusted data, line numbers for citation, the identity and ownership rules present as
instructions) and what we *accept* (the form and only the form; `unknown` where the model is
unsure; a refusal or malformed answer recorded as a gap rather than crashing). They cannot
show that Claude drafts good records. Only the acceptance run can, and it is deliberately
not part of `pnpm test`:

```bash
pnpm --filter @apps/analysis-worker smoke       # free model: proves a call works, nothing more
pnpm --filter @apps/analysis-worker demo        # free model (Groq's free plan, or local); not evidence
pnpm --filter @apps/analysis-worker acceptance  # claude-opus-5-6 only; costs money
```

The acceptance script refuses to run on any other model and exits 2, because a green tick
from a cheap model would mean nothing, and a green tick that means nothing is worse than no
tick. The architecture tests check the things that are easy to lose
quietly — that the runtime contains no domain words, names no tool, never imports a
fixture, and that dev-only surfaces refuse to run unguarded.

`pnpm test` loads `.env` itself, so a fresh clone needs no shell set-up.

The acceptance tests are mutation-checked: every claim above was confirmed to turn a test
red when the code behind it was broken on purpose — the access lookup, the identity guard,
the production refusal, the access-change record, and reading access fresh on every call.
A test that cannot fail proves nothing.

Slice 6's confirmation rules were checked the same way. Nine mutants, all of which turned a
test red: not recording the asking; untying the confirmation from the inputs; letting one
action's confirmation work on another; not spending it; never expiring it; refusing a
forged confirmation without recording it; treating an unverifiable confirmation as a first
visit; dropping the binding to the customer; and satisfying check 5 without a confirmation
at all.

Four tests in this slice passed for the wrong reason before being fixed, which is worth
knowing about, because all four were green and looked like evidence:

- One tampered a sealed confirmation by replacing its last character with `A`, which did
  nothing whenever the character was already `A` — so it was green at random.
- The same test then asserted that the answer mentioned `requestState`. The re-ask carries
  that word itself, so the assertion would have passed even if the forged confirmation had
  been **accepted**. It now asserts that the action did not happen and that we asked again.
- "Another customer cannot use Alice's confirmation" pointed Bob at *Alice's* ticket, which
  HelpDesk refuses to let him close anyway, and the seed denies Bob the tool outright. Two
  unrelated things were stopping him, so the test stayed green with our customer binding
  removed. It now uses a ticket Bob owns, with his access granted for the length of the
  test, leaving the binding as the only thing in his way.
- "A confirmation for one action cannot be spent on another" could not be written at all
  with a single risky tool in the fixture: there was no other action to present it on. The
  test now creates a second risky tool for its own duration, and deleting the tool-name
  check fails it.

The first two were found by re-reading a passing test; the last two only by mutation
checking. Nine mutants were tried and all nine turned a test red — but the first run of
them left two surviving, which is what exposed those tests.

Slice 7a was checked the same way, with twelve mutants. The first run left three alive, and
each one was a test of mine that proved less than it claimed:

- "The copy does not touch the developer's staged work" extracted `HEAD`, so the content
  staged was identical to `HEAD` and the damage was invisible. It now extracts `HEAD~1`.
- "A scanner that fails is not a scanner that found nothing" had no test at all, because
  secretlint does not fail on demand. The scanner is now injectable so a test can make it
  throw.
- **A comment in the code was simply wrong.** It said `SKIP LOCKED` is what stops two
  workers claiming one job. Deleting `SKIP LOCKED` left every test green, which is how the
  error surfaced: the row lock plus `status = 'submitted'` is what makes it safe, and
  `SKIP LOCKED` only stops a second worker *waiting*. Both the comment and the test are
  corrected, and the test now holds a real lock open rather than hoping two calls contend.

---

## Secrets

Real values live only in `.env`, which is git-ignored and has never been committed.
`.env.example` carries **names only**. The product code holds no fallback secret: it reads
the environment and fails closed. The identity signing key is generated locally with
`pnpm --filter @apps/tool-runtime keygen`; no key material is in the repo.
Two more keys protect the action records, `INPUT_FINGERPRINT_KEY` and `SAVED_ANSWER_KEY`:
without both, every tool call is refused before the app is called. The two credential-shaped strings in the repo belong to
the dev fixtures, which cannot run in production.
