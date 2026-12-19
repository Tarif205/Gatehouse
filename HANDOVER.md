# HANDOVER — takeover packet

**Updated: 19 Dec 2026, after slice 2.**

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
| Commit | `99c241a` — "Slice 2: a customer reads only their own records" |
| Remote | https://github.com/Tarif205/Gatehouse — pushed, local and remote in step |
| Tests | **26 passing** (11 slice 1, 9 slice 2, 6 architecture) |
| Typecheck | clean |
| Deployed anywhere? | **No.** Nothing has ever been deployed. Verified in test only. |

### Delivery stage, stated precisely

`implemented` → **`verified in test`** → ~~independently reviewed~~ → ~~approved~~ →
~~deployed~~ → ~~verified live~~

Claim only the stage the evidence supports. Slices 1 and 2 are *verified in test*. No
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

Only one of the eight containers exists: the **tool runtime**. There is no dashboard, no
request handler, no analysis worker, no sign-in service.

### Layout

```
apps/tool-runtime      the only product app built so far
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
pnpm test                       # expect 26 passing
```

To run it by hand, two terminals: `pnpm dev:helpdesk` (4001) and `pnpm dev:runtime`
(**4555** — the permanent dev port; 8080 is taken and 87xx fails under Windows reserved
port exclusions). Then `pnpm --filter @fixtures/dev-pass mint alice helpdesk`.

Read in this order: `agent-ready-mcp-platform_documents/CLAUDE.md`, then
`docs/01_Blueprint.md`, then `docs/05_Slice_Map.md`, then `development_process.md`.

---

## 4. What is deliberately not built

State these in any demo. None is an oversight.

| Not built | Where it belongs |
|---|---|
| Real sign-in at the app's own login — **passes are minted by a dev fixture** | B3, then its own slice |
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
| **B1** | How the customer's identity reaches the app. Today: a trusted `X-Customer-Id` header plus the app key. A design for signed identity tokens is proposed but **not built**. | slice 3 |
| **B2** | Cloud provider and region. Blocks deploying, not building. | before first live verification |
| **B3** | Which OAuth product for the sign-in service, and confirmation it can delegate to each app's own login. Researched; recommendation pending owner decision. | before slice 5 |

**Spec gap found during B3 research (19 Dec):** MCP revision 2026-07-28 **deprecates
Dynamic Client Registration** in favour of Client ID Metadata Documents (CIMD). Neither is
mentioned in `03_Tech_Stack.md` §11. The runtime does not implement client registration
at all yet, so nothing is broken — but whichever provider is chosen must support CIMD.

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

**Slice 3 — "Sara removes Alice's access and Alice's next request is refused."**

Note that *enforcement* is already proven (slice 1 test 8, slice 2 test 3): access is read
fresh on every request, so removal takes effect immediately. What is missing is any way
for a developer to **set** access at all — today it exists only as seeded rows. Slice 3
builds that path and the record of who changed what.

Do not start B1's signed-token work or B3's sign-in service as part of slice 3.
