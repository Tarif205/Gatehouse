# HANDOVER — takeover packet

**Updated: 19 Dec 2026, after slice 5.**

A fresh session should be able to continue from this file alone, without reading any
earlier conversation. If something here is wrong or missing, that is a defect in this
file — fix it here rather than working around it.

> **Maintenance rule:** update this file at the end of every slice, from what was
> actually verified — never from what was planned. Distinguish *completed facts* from
> *intentions*.

---

## 1. Where the work stands

| | |
|---|---|
| Branch | `main` |
| Commit | see `git log -1`; the last feature commit is slice 3's |
| Remote | https://github.com/Tarif205/Gatehouse — pushed, local and remote in step |
| Tests | **74 passing** (11 slice 1, 9 slice 2, 10 slice 3, 12 slice 4, 13 slice 5, 8 identity, 7 architecture, 4 ports) |
| Typecheck | clean |
| Deployed anywhere? | **No.** Nothing has ever been deployed. Verified in test only. |

### Delivery stage, stated precisely

`implemented` → **`verified in test`** → ~~independently reviewed~~ → ~~approved~~ →
~~deployed~~ → ~~verified live~~

Claim only the stage the evidence supports. Slices 1-5 are *verified in test*. No
independent review has happened; the same person wrote the code and the tests.

---

## 2. What is built

**Slice 1 — a customer creates a record in their own app through MCP.**
A signed-in customer calls a published tool through an MCP client; the five checks run in
order; the developer's app is called as that customer; an action record is written.

**Slice 2 — a customer reads only their own records.**
A second operation (GET) became a working tool by adding a database row. **No runtime
logic changed.** The app's ownership gap is real but unreachable through the platform,
because no capability record names that path.

**Identity modes (B1, decided and built 19 Dec).** A capability record names one of three
ways the customer's identity reaches the app: **A** a short-lived token we sign and the app
verifies against our public key at `/.well-known/jwks.json` (the default); **B** the
customer's own token forwarded, where the app already issues them; **C** a plain header,
local fixtures only. It fails closed: in production a record whose setting is missing,
unreadable or mode C refuses the call and never falls back. The fixture now verifies
signatures, so a bare header gets a 400 from the app itself.

**Slice 3 — a developer sets who may use a tool.**
The access write path exists, over HTTP, at `/projects/:slug/access`. Removal takes effect
on the next request with nothing to push or clear, because the runtime re-reads the setting
every time. A request already in flight **finishes** (failure F2). Every change is written
to a new `access_change` record: who, what, from what, and why.

**Slice 4 — a repeat does not act twice (failure F1).**
All three layers the blueprint asks for. **1** The agent app marks a repeat by sending the
same id in the call's `_meta` under `com.gatehouse/request-id`; we return the answer saved
the first time and do not call the app. **2** When it sends no id, an identical call from
the same customer to the same tool inside the tool's own `repeatWindowSeconds` counts as a
likely repeat. Both only apply to tools whose record says they are *not* safe to repeat, so
reading is never blocked or served stale. **3** The id goes to the app as
`Idempotency-Key`, so an app with its own duplicate rule can apply it.

A request that was **sent** and never answered is marked `outcome_unknown` and never
guessed at. The customer is told plainly that we could not learn whether it completed; the
reply deliberately never says "nothing was changed", because that is a claim we cannot make.
A later repeat is re-sent **only** where the record says the app honours the request id;
otherwise it is refused again.

**Slice 5 — publishing a version, and what happens to access (blueprint 8.8).**
Publishing marks a draft live in one transaction; the runtime serves it from the same link
with nothing generated, deployed or restarted. A unique index allows only one live version
per project, so no code path can produce two or none. Rolling back marks the previous
version live again, and because access belongs to a version its own settings return with
it — nothing is restored separately or merged.

Access carry-forward follows the rule decided 19 Dec: copied forward only where the
operation (method, path, connection type), the effect, and the risk (*needs confirmation*,
*safe to repeat*) are all identical. A description or input change alone does not reset it —
the permission question has not changed. Changed tools get no access and a `pending` flag
that **blocks publishing** until the developer confirms. New tools get none. A removed
tool's access ends with its version. Copies are written at *prepare* time, not at publish,
so review shows them pre-filled and the developer can change them first; each copy is
recorded with the reason "copied from vN".

Of the eight containers, the **tool runtime** exists and the **request handler** has been
started — its access write path and publishing, nothing else. There is no dashboard, no
analysis worker, no sign-in service.

### Layout

```
apps/tool-runtime      our one shared MCP server
apps/request-handler   the developer's side: ONLY the access write path so far
packages/shared        the capability record's shape - one definition both sides share
fixtures/              DEV-ONLY scenery. Never shipped. Not importable from apps/.
  helpdesk             stands in for "the developer's running app"; holds a PLANTED
                       ownership gap on GET /tickets/:id, on purpose
  dev-pass             mints a test pass while the sign-in service does not exist
```

---

## 3. Start here

```bash
pnpm install
cp .env.example .env            # fill in the two dev values
docker compose up -d            # PostgreSQL on 5433
pnpm db:push && pnpm seed
pnpm test                       # expect 74 passing; it loads .env itself
```

To run it by hand: `pnpm dev:helpdesk` (4001), `pnpm dev:runtime`, and if you need the
access path `pnpm dev:access` (4102). Then `pnpm --filter @fixtures/dev-pass mint alice
helpdesk`.

> **Ports (settled 19 Dec).** The runtime is **8420**, the access path **8421**. `PORT`
> overrides both, and each app prints the port it chose and where that came from. If a port
> will not open, the app explains why and what to run next instead of failing with `EACCES`.
>
> This replaced 4555, which was agreed on 18 Dec and unusable by 19 Dec: Windows reserved
> 4490-4589 for Hyper-V. Those blocks are assigned at boot and **move**, so treat any fixed
> port as temporary. List them with
> `netsh interface ipv4 show excludedportrange protocol=tcp`.

Read in this order: `agent-ready-mcp-platform_documents/CLAUDE.md`, then
`docs/01_Blueprint.md`, then `docs/05_Slice_Map.md`, then `development_process.md`.

---

## 4. What is deliberately not built

State these in any demo. None is an oversight.

| Not built | Where it belongs |
|---|---|
| Real sign-in at the app's own login — **passes are minted by a dev fixture** | B3, then its own slice |
| **Developer sign-in for the access API** — it trusts its caller and refuses to start without `ALLOW_UNAUTHENTICATED_ACCESS_API=yes-local-only` | with the request handler proper |
| CIMD / client registration | with the sign-in service |
| Managed secret vault — one env var behind `vault.ts` | B2 |
| Trimming inputs before storing them (section 11 wants sensitive content removed), so `action_record` stores a fingerprint of the inputs and not the inputs | its own piece of work |
| **Anything that creates a draft version.** The analysis worker is what will; until then a draft has to be written directly, as `slice5.test.ts` does | slice 7 |
| A dashboard. "Review" is an HTTP endpoint returning the pre-filled access, not a screen | with the dashboard |
| Confirmation flow — the check exists and fails closed, but no record uses it | slice 6 |
| Analysis worker and the discovery agent | slice 7 |
| Legacy adapters (`connectionType: "adapter"`) — fails closed today | Phase 2, blueprint §16 |

---

## 5. Open decisions

Each needs the project owner. None can be decided by an agent.

| | What it is | Needed by |
|---|---|---|
| ~~**B1**~~ | **Decided and built, 19 Dec.** Three identity modes, signed token by default, failing closed in production. See section 2. | done |
| **B2** | Cloud provider and region. Blocks deploying, not building. | before first live verification |
| **B3** | **WorkOS AuthKit agreed for the pilot, built so it can be replaced.** Still open: the owner is confirming per-connection pricing with WorkOS directly. Each developer's app login is expected to count as one connection, so cost scales with developers, not users. Fallback: self-hosted Keycloak, whose RFC 8707 support is experimental. **Not built.** | before slice 5 |

**Spec gap found during B3 research (19 Dec), now recorded:** MCP revision 2026-07-28
**deprecates Dynamic Client Registration** in favour of Client ID Metadata Documents
(CIMD). `03_Tech_Stack.md` §11 now states CIMD as a requirement for whichever provider is
chosen. The runtime implements no client registration yet, so nothing is broken.

**Settled 19 Dec — `tools/list` does both.** The list is filtered to what the customer may
use (blueprint C5), *and* a call to a tool missing from that list still reaches the five
checks, so it is refused in words and written to an action record. The way this works
matters if anyone touches it: **every live tool is registered** with the SDK (that is what
keeps `tools/call` arriving at our handler) and the SDK's own `tools/list` handler is then
**replaced** with ours. Not registering a tool, or using the SDK's `enabled` flag, both make
the SDK answer `tools/call` itself — "not found" or "disabled" — before our checks run, so
the attempt leaves no trace. A test covers exactly that case.

---

## 6. Known weaknesses

- **No independent review.** Builder and checker are the same party. Blueprint §20 wants
  this separated; it has not been.
- **Prompt injection is unresolved at the assistant boundary.** Slice 2 proves the runtime
  returns app text as data and acts only on the record. It cannot prove an assistant
  won't obey text inside a returned record. Blueprint §15, risk row 7, stays open.
- **Two credential-shaped strings are in the repo**, in dev fixtures that throw when
  `NODE_ENV=production`. Product code has no fallback secret; it fails closed.
- **Simultaneous duplicate sends are not fully solved, and cannot be by us alone.** Our
  check-then-act has a theoretical race. A unique index claims one *success* per request id
  for a non-repeatable tool, and a test proves that index exists and is shaped correctly —
  but no test proves the race itself, because two calls through the handler were serialised
  ~14ms apart and never reached it. And an index cannot stop the *app* from acting twice:
  if the app has no duplicate rule, two truly simultaneous sends can create two tickets.
  That is precisely why the blueprint has layer 3, and why `appHonoursRequestId` matters.
- **Running on Node 22**, while `03_Tech_Stack.md` specifies Node 26 LTS. Upgrade before
  deploying.

---

## 7a. Where to look first in slice 5's code

`apps/request-handler/src/publishing.ts` holds the whole rule. `accessRelevantChange` is
the function to read first: it decides whether a tool's permission question has changed,
and everything else follows from it. Deliberately NOT compared there: description and
inputs.

---

## 7. Next action

**Slice 6 — "Alice confirms a risky action before it happens."**

Check 5 already exists and fails closed, but no record uses it: `needsConfirmation` has
never been true on a live tool, so the check has only ever been proven by a unit-style
test. What is missing is the approval itself — bound to the tool *and* its inputs, with a
short expiry, and not replayable for a different action.

Watch for: the MCP SDK has a first-class way to do this. `inputRequired` / `elicitInput`
appear in its API, and `ctx.mcpReq.inputResponses` carries a retried request's answers.
Check whether that mechanism fits before building a confirmation flow by hand — the same
check paid off in slice 4, where the SDK turned out to carry a client's request id through
`_meta` intact.

Do not start B3's sign-in service as part of slice 6; the owner is still confirming WorkOS
pricing.
