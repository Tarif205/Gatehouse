# HANDOVER — takeover packet

**Updated: 19 Dec 2026, after slice 3.**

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
| Tests | **49 passing** (11 slice 1, 9 slice 2, 9 slice 3, 8 identity, 7 architecture, 5 ports) |
| Typecheck | clean |
| Deployed anywhere? | **No.** Nothing has ever been deployed. Verified in test only. |

### Delivery stage, stated precisely

`implemented` → **`verified in test`** → ~~independently reviewed~~ → ~~approved~~ →
~~deployed~~ → ~~verified live~~

Claim only the stage the evidence supports. Slices 1-3 are *verified in test*. No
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

Of the eight containers, the **tool runtime** exists and the **request handler** has been
started — only its access write path, nothing else. There is no dashboard, no analysis
worker, no sign-in service.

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
pnpm test                       # expect 49 passing; it loads .env itself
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
| Request IDs / duplicate protection | slice 4 |
| Publishing, versions, rollback | slice 5 |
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
- **Running on Node 22**, while `03_Tech_Stack.md` specifies Node 26 LTS. Upgrade before
  deploying.

---

## 7. Next action

**Slice 4 — "A repeated request does not create a second ticket."**

The first slice where the platform must remember something about an attempt rather than
just check it. Needs: a request ID carried on every call, the saved answer returned for a
repeat, and the *outcome unknown* case resolved by asking the app rather than guessing —
blueprint failure F1. `action_record` already exists and is written for every attempt,
which is the foundation; what is missing is the request ID and the repeat lookup.

Do not start B3's sign-in service as part of slice 4; the owner is still confirming
WorkOS pricing.
