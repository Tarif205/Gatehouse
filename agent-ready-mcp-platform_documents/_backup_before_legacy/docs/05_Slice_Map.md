# Slice map — build order as vertical slices

*As of 19 Dec 2026.* Companion to `01_Blueprint.md` (architecture) and `04_Tool_Runtime_Guide.md` (runtime build order). Method: `../development_process.md`, Phase 1.

**Status of this document: proposal.** It changes *the order work is delivered and judged*, not any architectural decision. The blueprint's 8 containers, 5 checks, 11 records and technology choices are untouched. Every slice below is assembled from parts the blueprint already specifies.

Running example as always: **Sara** owns **HelpDesk**; **Alice** and **Bob** are her customers.

---

## 1. Why this document exists

`04_Tool_Runtime_Guide.md` §6 records a build order for the tool runtime:

> (1) project with the SDK → (2) hard-coded "hello" tool → (3) tools from PostgreSQL → (4) sign-in check → (5) five checks → (6) calling the app → (7) recorder, logs, rate limits → (8) **Vitest + Testcontainers + end-to-end (publish HelpDesk, connect Claude, create a ticket)** → (9) Docker image, deploy.

That is a sound list of *components*, but as a delivery order it puts the first complete journey at step 8. Steps 3–7 each finish a capability with no customer able to do anything, and the integration between them — identity, records, access reads, the app call — is only exercised at the end. That is the failure mode in `../development_process.md` Phase 1: each step reports complete, and the first real journey discovers that the pieces disagree.

**This document re-orders the same work so that a real journey exists at the earliest possible moment and never stops existing.** The component list does not change; when each component is judged *done* does.

---

## 2. What is already settled (do not re-derive)

`01_Blueprint.md` is the PRD. Phase 0 of the development process is effectively complete:

| Phase 0 requirement | Where it already lives |
|---|---|
| Intended users and outcomes | Blueprint §1, §3.3 |
| Scope and exclusions | §2.1 ("complete" vs. "not realistic by 15 Dec") |
| Constraints and architecture decisions, with reasons and rejected alternatives | §14 |
| Retained decisions / owner authority | `CLAUDE.md` "Rules that must never be broken", "Decisions to respect" |
| Open items | §15, `CLAUDE.md` "Open items", `(proposal)`/`(new)` markers |
| **Slice map** | **missing — this document** |

The blueprint also already records the acceptance criteria for the first slice, in §15 *Next validation milestone*:

1. Alice creates a ticket; Bob is refused when he tries.
2. Neither can read the other's tickets by changing an ID.
3. Copying Alice's link does not let Bob act as Alice.
4. Removing Alice's access stops her next request.
5. A repeated request does not create a second ticket.
6. The agent's proposal matches the hand-built reference integration.
7. The app's records and our action records agree, not just the agent's reply.

Those seven lines are slice-shaped already. The map below is mostly a matter of assigning each one to a slice and stating what else that slice needs.

---

## 3. Two pieces of groundwork that are not slices

Both have no customer-facing result. Per Phase 1 ("slicing does not mean abandoning architecture"), they are **bounded** and **connected to the tracer immediately** — they are not permission to build infrastructure indefinitely.

### G1 · MCP transport spike *(keep from the existing build order)*

Steps 1–2 of the runtime guide: a Node project with MCP SDK v2, one hard-coded `hello` tool, opened in MCP Inspector and in Claude.

**Why it survives as a spike:** it answers questions nothing else can answer cheaply — does SDK v2 work, does opting in to MCP revision `2026-07-28` behave (the guide notes the SDK defaults to `2025-11-25`), does a real assistant reach a dev server at all. Timebox it. **It is a spike, not a slice** — it proves transport and nothing about the product. Its `hello` tool is thrown away in G2.

### G2 · HelpDesk reference app *(fixture)*

A minimal real HelpDesk: `POST /tickets`, `GET /tickets`, its own login, an OpenAPI description, tickets owned by a customer.

**Why it is needed first:** every slice below calls a real app. There is no HelpDesk yet — it is a design case, not a deployed system. This also produces the **hand-built reference integration** that §15 risk row 1 requires for judging the discovery agent later, so it is doing double duty.

Keep it small and deliberately imperfect: it should include at least one planted ownership gap, so the validator and the findings path have something true to find (§15, risk row 2).

---

## 4. The slice map

| # | Customer-visible outcome | Main dependency | Proof that it works |
|---|---|---|---|
| **1** | **Alice, in Claude, creates a HelpDesk ticket as herself** | G1, G2, one hand-written capability record | Ticket exists in HelpDesk owned by Alice; Bob refused; identity-in-input refused; action record written |
| 2 | Alice reads only her own tickets | Slice 1 | Bob cannot read Alice's by changing an ID; Alice's link does not let Bob act as Alice |
| 3 | Sara removes Alice's access; Alice's next request is refused | Slice 1 + an access-setting write path | First request after removal is refused; an in-flight request finishes (F2) |
| 4 | A repeated request does not create a second ticket | Slice 1 | Same request ID returns the saved answer; repeat-window detection; *outcome unknown* is resolved by asking the app |
| 5 | Sara publishes a version and the live tools change at the same link | Slices 1–2 | Draft → live is one atomic change; rollback restores the previous version; link unchanged |
| 6 | Alice confirms a risky action before it happens | Slice 1, a tool marked *needs confirmation* | Approval is bound to tool + inputs + short expiry and cannot be replayed for another action |
| 7 | Sara connects a repo and receives a proposal she can review | Slices 1–5, G2's planted gap | Proposal's records match the hand-built reference; the planted gap appears as a blocking finding |

### Slice 1 in full — the tracer

> **"Alice, in Claude, creates a HelpDesk ticket as herself, and it appears in HelpDesk under her account."**

This is the tracer bullet. It crosses every boundary the architecture is uncertain about, in one thin path:

```
Claude → /:app on the tool runtime → pass checked → live capability record read from PostgreSQL
      → access checked (fresh) → app key from the vault → HelpDesk API called as Alice
      → real result returned → action record saved
```

**Deliberately excluded:** the dashboard, the request handler, the analysis worker, the discovery agent, versions, publishing, email, rate limits. None of them are on this path.

**The capability record is written by hand** (a seed row) for this slice. That is a legitimate scope cut — "one hand-written record" — and not a mock: the runtime reads it from PostgreSQL exactly as it will read a published one. Compare with *"pretend the booking saved"*, which would not be legitimate. **Nothing about the result shown to Alice may be simulated.**

**Acceptance criteria** (observable, and each one fails if the feature is absent):

1. Alice submits `create_ticket` from Claude → **exactly one** ticket exists in HelpDesk, owned by Alice, and the confirmation Claude shows reflects the stored ticket (not the request).
2. Bob, without create access, submits the same tool → refused with a clear reason, and **HelpDesk is never called**.
3. A tool call carrying a `customer_id` input naming Bob, sent with Alice's pass → identity comes from the pass; the input is refused or ignored. *(`CLAUDE.md`: identity is never a tool input.)*
4. A pass issued for another app's link, used at `/helpdesk` → refused (check 1, resource binding).
5. HelpDesk returns an error or is unreachable → Alice sees the failure; **no success is reported**; no action record claims success.
6. Every call writes an action record holding the result of each of the five checks and the outcome.
7. HelpDesk's own ticket list and our action records **agree** — not just Claude's reply. *(§15 milestone 7.)*

**Assumptions to confirm before starting — see §5.**

**What slice 1 establishes once it passes:** the MCP transport, the OAuth shape, the record→tool translation, the five-checks order, the vault read, the app call, the identity rule and the action record all work *together*. Slices 2–7 then repeat a proven pattern instead of discovering it.

**What it does not establish:** scale, rate limits, multi-tenant isolation under load, discovery-agent quality, publishing, rollback, or anything about a second app.

---

## 5. Blocking questions for slice 1

Per Phase 0, these are the ones that change the implementation, batched with a recommendation. They are already open items in `CLAUDE.md` / §14 — slice 1 is the point at which they stop being deferrable.

| # | Question | Why it blocks slice 1 | Recommendation |
|---|---|---|---|
| B1 | **How is Alice's identity passed to HelpDesk?** Header, on-behalf-of token, per-customer key? | It is the `X-Customer-Id` line in the `server.ts` sketch, marked *example only*. Slice 1 cannot call the app as Alice without it. | Pick one mechanism for HelpDesk, record it in the capability record's *identity source* field, and treat it as per-app from the start. Do not hard-code it in the runtime. |
| B2 | **Which cloud and region?** | Managed PostgreSQL and the vault are both cloud-specific, and slice 1 reads from both. | Decide now, or run slice 1 against local Postgres + a local vault stand-in with the vault interface behind one module (`vault.ts` already isolates it). |
| B3 | **Which OAuth product, and does it connect to HelpDesk's login?** | Slice 1 needs a real pass. §15 flags "connecting each app's login takes real work". | Since G2 is our own app, the login is ours to shape — but choose the product before slice 1 so the sign-in service is not rewritten in slice 3. |

Not blocking for slice 1: AI provider and data terms, action-record retention, repeat-window length, org roles beyond owner/admin, how customers find the link, pricing.

---

## 6. Why the discovery agent comes last

Slice 7 is the product's differentiator and it is deliberately the **last** core slice. This follows the blueprint's own reasoning, not a preference:

- §15, risk row 1: *"Build one integration by hand first, then compare the agent's proposal with it; measure how many tools it gets right, misses or invents."* The comparison is impossible until the hand-built integration exists. G2 and slice 1 **are** that reference.
- The agent's output is a capability record. Until the runtime reliably turns a record into a working, checked tool, "the agent proposed a good record" is unverifiable — there is nothing to execute it against.
- §2.1 already states that proof the agent understands real repositories "needs experiments". Experiments need a measuring instrument. Slices 1–5 build it.

**Tension worth naming:** if what the company wants to see first is the AI, this order shows it last. That is an owner decision, not a technical one. A middle path is to run the discovery agent on HelpDesk as an *offline experiment* in parallel — judged by eye against the hand-built records, publishing nothing — which buys evidence about the biggest product risk without putting the agent on the delivery path early. Flagged for Sara's side of the decision; not assumed here.

---

## 7. How the dashboard fits

The developer dashboard is a **layer**, not a slice, and "build the dashboard" is not an assignment. Each slice gets the thinnest developer-facing surface it actually needs:

| Slice | Developer surface needed |
|---|---|
| 1 | none — seed row |
| 3 | one way to set and remove access (request-handler endpoint is enough; a screen is optional) |
| 5 | publish and rollback |
| 7 | the review screen (findings, approve/reject/fix-first, access settings) |

React, TanStack, shadcn/ui and Monaco (`03_Tech_Stack.md` §5) arrive when the slice that needs them arrives. Monaco in particular is only needed for slice 7's code view.

---

## 8. Rules carried into every slice

From `../development_process.md`, the ones that bind hardest here:

- **Evidence must be able to fail.** §15 milestone 7 — *"the app's records and our action records agree, not just the agent's reply"* — is the project's own statement of this. A green check that only inspects Claude's reply is a vacuous pass.
- **Guard at the boundary, before the first side effect.** The five checks already express this; the equivalent for development is that no test may reach a real HelpDesk instance that holds anything other than synthetic customers, and the AI provider must be blocked at the client boundary in ordinary tests (`03_Tech_Stack.md` lists `gitleaks` before the AI step for the related reason).
- **Three separate claims.** `verified in test` ≠ `deployed` ≠ `verified live`. The runtime guide's step 9 (Docker, deploy) is not the same claim as slice 1 passing locally.
- **Database-first for additive dependencies.** The 11 record kinds arrive across slices. Each slice's tables ship, are verified, and only then does the code depending on them go live. Never alter a migration that has already run.
- **No feature, no bug.** Every slice's acceptance test must fail if the feature is removed. "No errors" is not a result; a written ticket owned by the right customer is.
