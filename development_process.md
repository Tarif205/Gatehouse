# Development Process — What to Focus On While Building

Source: `AI_AGENTS_DETAILED_GUIDE.docx` (27 lessons from building software with AI agents, Tanvir / Chief of Agents). This file reorganises those lessons by **when you need them**, so it can be read as a working process rather than a list.

The booking-app examples from the guide are kept where they make a rule concrete.

---

## The one-line version

> Decide the outcome before the code. Build one thin complete journey through the real stack. Prove it with evidence that could have failed. Write down what was actually verified so the next session doesn't guess.

Everything below is a consequence of that sentence.

---

## Phase 0 — Before any code (Lessons 1, 2, 27)

**Focus: get the hidden decisions out of your head and into a file.**

| Do | Why |
|---|---|
| Read existing project material **first**, then ask only the unresolved questions that would change the result | An agent (or you, in three weeks) cannot infer product decisions from a short request. Wrong assumptions are cheap now, expensive later. |
| Batch blocking questions in **one** pass, each with a recommended answer and its tradeoff | So the owner sees how the answers fit together |
| Write a **PRD** (product requirements doc): users, outcomes, scope, exclusions, constraints, architecture choices, retained decisions, slice map | One source of truth. A long chat log contains the facts but can't distinguish a current decision from an abandoned idea. |
| Record **choice + rationale + consequence**, not just yes/no, with a date | Lets a future change be assessed, not just discovered |
| Name the few decisions **you** keep | The guide's author reserves three: merge to main, production database changes, publishing. Pick yours explicitly and delegate the rest. |

**Classify every question by what it blocks:** architecture, acceptance criteria, or authority. Whether customers must sign in blocks the build. Whether the button is rounded does not.

**Self-check:** can someone else state the intended outcome and the settled decisions without re-running the interview? If not, the decision record is the bug.

---

## Phase 1 — Shape the work: vertical slicing (Lessons 3, 4, 12, 9)

**Focus: the unit of delivery is a user outcome, not a technical layer.**

This is the structural backbone of the whole process — the source gives it its own foundations chapter, more space than any other single lesson. Everything in Phase 3 (what counts as evidence) depends on having sliced correctly in the first place.

### First: what the layers actually do

A product usually separates these responsibilities:

| Layer | Job |
|---|---|
| **Frontend** | what a person sees and interacts with — pages, forms, buttons, loading states, errors |
| **Application logic** | decides what an action *means* and whether it is allowed |
| **API** | a defined way for one component to request work from another |
| **Database** | stores information so it survives a refresh, a new session, a restarted server |

Booking a haircut, end to end: the frontend lets a customer pick Tuesday 10:00 → the request travels through an API → the application checks the slot exists, is still available, and that this customer may book it → the database stores the booking → the application returns its identifier and confirmed time → the frontend shows confirmation.

Each part has a distinct job. **The customer benefits only from their connection.**

Two caveats worth holding onto:

- An **API is an interface, not necessarily a separately deployed server.** A small app may handle several of these responsibilities inside one framework or process.
- **Not every task needs a database.** A static calculator delivers a complete, useful outcome entirely in the browser.

Include the layers the outcome *actually* needs — no more.

### Why finishing layers conceals unfinished work

Suppose you ask an agent to "finish the entire frontend first":

- It builds polished booking screens using **invented availability** and a success message that appears **immediately**.
- A second agent builds a booking API that expects a **different date format**.
- A third creates tables using a **different definition of a slot**.

Every assignment can be reported complete. The customer still cannot make a reliable booking.

The missing work is **integration** — making the components agree about data, identity, validation, errors and timing. Postpone it and fundamental disagreements spread across many screens and endpoints before anyone discovers them. A convincing screenshot is the most misleading artifact of all, because it hides mocked data and disconnected actions.

> This does not make layers bad. Separating responsibilities is good architecture. The problem is choosing **"complete the whole layer" as the unit by which useful delivery is judged.** Keep sensible layers inside the system while delivering small user journeys through them.

### So what *is* a vertical slice?

> **A vertical slice is one narrow, meaningful outcome connected across all the responsibilities it genuinely needs.** The scope is narrow; the path is real.

First booking slice:

> "A customer books one available appointment for one service at one venue, and can see the saved confirmation."

**What that slice must include:**

- a selection control
- a request contract
- an availability check
- a way to prevent conflicting bookings
- saved data
- confirmation **derived from that saved record**
- the minimum error behaviour required not to lie to the customer

That last item is not optional polish. **Showing success after a failed save breaks the outcome**, even when the happy-path screen looks perfect.

**What it does not include:** recurring appointments, payments, a calendar dashboard, reminder messages, multiple venues. Those are additional outcomes, not missing pieces of this one.

### Layer planning vs. slice planning

| Planning question | Organised by layer | Organised by vertical slice |
|---|---|---|
| First assignment | Build every booking screen | Let one customer book one available slot |
| Evidence of progress | Screens or endpoints exist | A saved booking is confirmed through the real journey |
| When components meet | Often after several are built | During the first small outcome |
| Typical hidden risk | Mocked success, incompatible contracts | Edge cases outside the slice's stated scope |
| Next assignment | Finish another entire component | Add another bounded user outcome |
| Architecture | Separate technical responsibilities | *Can use the same separate responsibilities* |

Note the last row. Slicing is a statement about **how delivery is organised and judged**, not about whether the system should have architectural layers.

### Is this a slice? — the naming test

| Proposed work | Verdict | Say this instead |
|---|---|---|
| "Build frontend" | technical component | "Customer books one slot and sees saved confirmation" |
| "Add booking table" | supporting data task | fold into the first booking journey (separate migration handling if needed) |
| "Build all booking features" | too broad | book / view / cancel / reschedule as distinct outcomes |
| "Make a booking button" | too disconnected | "Submit a valid request and show the authoritative result" |
| "Cancel one future booking" | usable slice | specify authorisation, state change, visible cancellation result |

### How to split a large feature into slices

Start by listing **what users are trying to accomplish**:

- "Bookings" — too broad
- "Build the API" — a component, not an outcome
- "Book one slot" — an outcome ✓

Then enumerate the other outcomes: view an existing booking, cancel it, receive a reminder, reschedule it. Order them **by dependency and by what you most need to learn**.

**Dimensions you can narrow along:** one user role · one service · one venue · one input method · one business rule.

**Keep the cut honest.** "One venue only" is a valid scope choice. *"Pretend the booking saved"* is prototype behaviour and must never be presented as the completed production journey.

**Both failure modes are real:**

- Too large — a slice containing every variation.
- Too small — a slice where no meaningful result can be checked. A new database column can be a necessary *task inside* a slice, or a separately reviewed infrastructure change, but **by itself it is not the customer's booking outcome.**

### Slicing does not mean abandoning architecture

This is the most common misreading, so it's worth stating directly. A slice crosses responsibilities; it does **not** mean putting all code in one file or duplicating a database client for every feature.

- Reuse stable shared components.
- Keep contracts and invariants explicit.
- When a shared component must change, assess the effect on **earlier slices** and include the relevant regression checks.

Some foundational work has no immediate user-facing result — setting up a build pipeline, choosing an identity provider. **Bound that work and connect it to the first tracer journey quickly.** Two opposite errors to avoid:

- Using "architecture first" as an excuse to postpone every runnable outcome indefinitely.
- Rushing a security-sensitive design choice just to claim a fast first slice.

### Why it actually matters: falsifiability

The underlying point is that slicing makes progress **falsifiable**.

> A complete journey can be tried and **shown to fail.** A set of isolated components is much easier for an agent to call finished without ever establishing that the product works.

That is the whole argument. Layer-shaped work produces artifacts that are easy to count and hard to disprove. Slice-shaped work produces a claim that reality can refute — which is the only kind of progress worth reporting.

### Prove one complete path first (tracer bullet)

Before repeating a pattern across features, run **one thin journey through the intended stack** to find out whether the architecture and connections actually work.

Pick a tracer that crosses your **uncertain** boundaries. A static home page is a useless tracer for a product whose real risk is authenticated database writes.

Keep three claims distinct — they prove different things:

- **Prototype** — answers a design question with throwaway implementation. Proves nothing about persistence, authorisation or deployment.
- **Tracer bullet** — thin real path through the intended system. Reveals integration assumptions. Still not production-ready.
- **Finished slice** — meets its agreed acceptance conditions at its delivery stage.

After the tracer, list what it *actually* tested and what remains untested (payments, scale, concurrency).

### Pick the simplest coordination shape

- **Sequence** — dependent steps, run once (a release checklist).
- **Loop** — repeat plan→build→check→fix until an exit condition (fixing a failing acceptance test). *The essential ingredient is the exit condition, not the repetition.* Without a budget or failure policy a loop churns code forever without progress.
- **Graph** — real branching, independent lanes, distinct authority (parallel specialist reviews plus an integration step).

Try sequence first. Escalate only when a dependency or branching need genuinely justifies it. **If removing a role changes nothing about the evidence or outcome, that role is unnecessary.**

---

## Phase 2 — Set up the environment (Lessons 16, 17, 18, 19)

**Focus: these are the lessons that cost real money and real data when skipped.** Do them before the first build command, not after the first incident.

### Never test against production data (17)

Check **four** boundaries, not one:

1. **Destination** — where does the connection actually point?
2. **Data** — synthetic records, not copies of customer data. Matching *schema* does not require copying personal information.
3. **Permissions** — can the test identity reach production *at all*?
4. **Migration route** — does the migration tool target the isolated system?

A different database *name* is not isolation. Separate databases do **not** isolate paid external services if the same provider credentials are in play.

### "Local" means local (18)

The guide's real incident: a tool labelled "local" inherited a production address from an environment default, cost ~$0.62, and acquired a production lease.

- Validate the parsed destination **before** creating a connection or acquiring a lease.
- Use a strict allowlist; **fail closed** on missing, malformed or unexpected config.
- Reject a remote host even when it looks like a legitimate company service.
- Add a regression check proving a production-like target is rejected *before any outbound call*.

**A warning printed after the request is too late. The guard belongs at the boundary, before the first side effect.**

### Keep secrets out of sight (16)

Secret handling is a **data-flow** problem, not a gitignore problem. Removing a key from Git closes one path and leaves these open: logs, exception details, diagnostic commands, process arguments, generated reports.

- Prefer diagnostics that report *presence or health* — `PAYMENT_API_KEY exists: yes` — never the value.
- Avoid full environment dumps and unrestricted process listings.
- Document variable **names** only.
- On exposure: follow the incident procedure and rotate. Do **not** paste the secret into the incident note — that's a second leak.

Trace each credential from storage → runtime → logs → artifacts and ask at every step whether it can print into model-visible output.

### Database ready before dependent code (19)

Order: **test the migration → get the required production approval → apply and verify → then merge/deploy the code that depends on it.**

- Additive, compatible changes (a nullable column) let old and new code coexist during the transition.
- **Never alter a migration that has already run.** Corrections get a new migration.
- "Additive" is not a free pass — large indexes, constraints and permission changes still have operational impact.
- Renames and removals need **expand-and-contract**: add, migrate usage, verify, remove later under its own authority.

Confirm **both** directions: does currently deployed code still work after the change, and will the new code find the schema it expects?

---

## Phase 3 — Build and verify (Lessons 20, 21, 22, 14, 15)

**Focus: make the evidence capable of failing.**

The working loop:

```
plan → implement → exercise acceptance criteria → inspect evidence
     → correct root causes → repeat if needed
     → independent review → report the established state
```

### Write acceptance criteria as observable scenarios

For the booking slice:

1. Given an available slot and a valid request → **exactly one** booking stored, confirmed slot shown.
2. Given a slot that just became unavailable → no second booking, recoverable "unavailable" message.
3. Given a failed save → interface reports failure and does **not** present it as confirmed.
4. On reload through the intended access route → reflects the saved booking, not browser state.
5. A customer cannot read or change another customer's booking via a guessed identifier.

Enforce the invariant (one booking per slot) in the **database or server concurrency mechanism**. A frontend check alone fails — two customers can see the same free slot at the same instant.

### No feature, no bug (22)

A test that only checks for the absence of errors stays green after the useful behaviour is deleted. The guide's incident: a broken screen was *removed* to make checks pass.

Assert **presence and behaviour**: the control renders, accepts input, fires the request, changes authoritative state, shows the correct result.

> **The test for your test:** reason through deleting or bypassing the feature. Would the check fail? If not, add a positive assertion.

A new regression check must **fail on the broken implementation and pass on the fix**. Never edit a test to bless a missing requirement unless the owner deliberately changed that requirement.

### Nobody grades their own homework (20)

A builder's completion report is a **claim to be verified**, not a result.

- Separate the concerns: code defects / security and access / maintainability / real user behaviour.
- Include a **runtime** check, not just static review — e.g. cancellation works in the browser, actually changes the saved booking, and cannot touch another customer's booking.
- The builder must not be able to mark independent findings approved.
- Independence needs **version agreement and access to the real artifacts**. A reviewer — human or model — handed only the builder's success summary is not independent; it is uninformed.

Many agents are not inherently stronger evidence, especially when they all read the same success narrative.

### Measure at the paid boundary (21)

The guide's incident: estimated 2,000–9,000 units, provider recorded **97,000**. Repeated local tests made real calls; CI lacked the key, so that path was invisible.

- Put the block **where the client issues the request**.
- Ordinary tests use controlled substitutes and reject live traffic.
- Exercise the guard with realistic-looking configuration so the failure path is reachable, while intercepting before anything escapes.
- For authorised real calls, record provider-reported usage and reconcile against billing. Count retries, repeated local runs and background tasks.

> **Vacuous pass:** if a missing key prevented every call before the guard was reached, the test did not prove the guard works. A green result in an environment *incapable* of the failure establishes nothing.

### Three separate claims about "done" (15)

| Claim | What it proves |
|---|---|
| Works locally | behaviour under local conditions |
| Deployed | an artifact reached an environment |
| Works live | real users can obtain the intended result there |

Configuration, permissions, routing and provider connectivity differ between environments. A preview booking can work while live is missing an environment variable. **Never infer user success from a deployment status.** If the live check wasn't run, the report says *not verified live* — even when the deploy tool says success.

Use precise status words and claim only what evidence supports:
`implemented` → `verified in test` → `independently reviewed` → `approved` → `deployed` → `verified live`.

### Tie evidence to the exact commit (14)

Test results must belong to the **precise commit proposed for merge**. Passing checks from an earlier version prove nothing about this one.

- Record commit, review findings, test commands, environment, screenshots/logs.
- If code changes after review, identify which evidence is invalidated and refresh it.
- Keep the change **one understandable story** — split unrelated refactoring out. Small does not mean dropping necessary safeguards.

The reviewer should be able to answer *what changed, why it's correct, what's uncertain, which version is being approved* without reconstructing the whole development conversation.

---

## Phase 4 — Continuity (Lessons 5, 6, 23)

**Focus: the next session starts cold. Write for it.**

### Git carries truth between chats (6)

A conversation gets long, falls out of context, and contains outdated claims. The repository has tracked changes and stable identifiers. Commit code and the project documents whose meaning depends on it, together.

**A commit identifies content; it does not prove the content passed tests.** Evidence must name its commit and environment.

Test: would a **clean checkout plus the handover** reproduce the established state? A required untracked file or machine-specific setting is a documentation defect to fix before calling the handover done.

### Every slice gets a takeover packet (5)

Four parts:

1. **PRD + slice map** — product agreement, decisions, dependencies
2. **Slice brief** — scope, design choices, setup, dependencies, exit tests
3. **Kickoff instructions** — what to read, inspect and do first
4. **Verified state** — branch, commit, completed work, evidence, review status, blockers, pending approvals, next action

Write it for a capable person with **no prior conversation**. Be specific where memory would otherwise fill the gap:

- Distinguish main from an unmerged feature branch.
- State whether a migration **exists** or has actually been **applied**.
- Say why a test is skipped.
- Record what was *actually verified*, not what was predicted.

**Validation:** start a fresh read-only session with only the packet. If it can't locate the verified work and name the correct next action without guessing, the packet is the problem.

### Put each kind of knowledge in the right store (23)

| Store | Holds |
|---|---|
| Documentation / wiki | architectural history — *why* the system is like this |
| Repository rules | mandatory current practice |
| Memory | cross-session preferences, navigation hints |
| Hooks | automatic context injection and enforcement |

**Authority order: running code and written project rules outrank remembered summaries.** Use memory to *find* material, then inspect the material.

When intended requirements and observed behaviour disagree, preserve both facts and investigate — the implementation establishes what exists; the owner's agreement defines what should exist. A conflict must never be resolved by whichever sentence entered context most recently.

---

## Phase 5 — Learn from failures (Lessons 24, 25)

**Focus: change the system, not just the current conversation.**

### Scar tissue (24)

After a serious failure: name it, record evidence, cause, impact and correction. Then pick its **durable home**:

- architectural context → documentation
- recurring failure pattern → repository rules
- critical repeatable boundary → **executable check, permission or database control**

A destination validator beats a note saying *be careful*. Verify the new control with the case that previously caused the incident, in an isolated or intercepted environment.

> **The question that matters:** what concretely happens when a fresh agent attempts the same dangerous action? If the answer is "it might remember," the strongest part of the repair is missing.

### House rules / skills (25)

Repeated an instruction **three times**? Package it. A useful skill states its **trigger, required inputs, procedure, expected evidence and boundaries**. Keep it narrow; test it on a real job; fix ambiguous steps.

A skill is procedural guidance, not a permission boundary — critical controls stay enforced by the system.

---

## Working with agents (Lessons 7, 8, 10, 11, 13, 26)

Relevant whenever part of the build is delegated.

### More freedom needs more structure (7)

Watching closely supplies dozens of invisible micro-corrections. The moment you walk away, those must already exist in writing: scope, reversible discretion, prohibited actions, real tool permissions, spending and duration limits, required evidence, and **what to do when blocked** — so a missing credential doesn't invite an unauthorised workaround.

A rule in prose is useful but weaker than a restricted credential or a destination check. Use both where the consequence warrants it.

### One lead, then specialists (8)

One lead **owns the outcome and integrates the result**. Specialists get narrow, independently evaluable assignments; builders implement and **separate** checkers verify.

An assignment names: task, expected result, inputs, files/area of responsibility, constraints, evidence.

Isolate concurrent work (e.g. Git worktrees) — but **worktrees isolate files, not shared databases or paid accounts**. Those need their own coordination.

### Shared state in coordinated work (10)

Keep **scope, diff, evidence, status and budget** as one current record. Every result identifies its input version and output evidence. A failed review returns to the responsible implementation path, and a new implementation invalidates earlier review.

**At the join, prove the tests and reviews apply to the version being proposed.** A pile of successful reports describing different versions is not evidence.

### Unattended runs (11, 13)

Before leaving: settle blocking questions, separate reversible choices from reserved decisions, write fences and budgets, open the branch and draft PR, define the required proof.

Typically withheld without an explicit written grant: merging, publishing, production database changes, force-pushing, secret exposure.

During the run: **stop only the blocked lane.** Independent authorised work continues. If SMS credentials are missing, finish the reminder settings screen and controlled provider tests — but do not claim a real message was delivered.

The final report must distinguish **verified / simulated / blocked-live** behaviour.

> **Pre-flight test:** describe the maximum possible effect of this run. If that's unclear, the fences aren't specific enough yet. Also walk the likely failure cases — budget reached, unclear requirement, production endpoint encountered, missing credential — and give each a defined action or stopping point.

Don't turn every reversible implementation detail into an approval request. The goal is meaningful delegation inside clear limits.

### Match the model to the task (26)

Route by **uncertainty, complexity and consequence** — not prestige:

- cheap/fast → bounded mechanical transformations with strong checks
- capable middle → ordinary implementation
- strongest → migrations, permissions, complex debugging, security and final risk review

Separate builder and reviewer lanes — but note that a different model is **not by itself** independent reasoning or adequate coverage.

---

## Misconception checklist

| Belief | Correction |
|---|---|
| Every slice needs a screen | No — an outcome can belong to an API consumer, operator, scheduled process. Don't invent a frontend. |
| Vertical slices ban frontend/backend split | They don't. Split as *subtasks* inside one outcome, with shared contracts and an accountable integrator. Neither subtask alone means the slice is done. |
| Mocks are always wrong | No — they make tests repeatable and prevent accidental paid/production traffic. They just don't prove the real provider accepts your request. State exactly what was simulated. |
| Green tests = approved | Only if the checks cover the relevant claims **and** ran where failure was possible. |
| Independent review needs many agents | It needs scrutiny with access to real changes and behaviour. One human, one scanner, or one distinct agent can qualify. |
| "Database first" always | Applies to compatible additive dependencies. Removing a field first breaks old code. |
| Memory replaces the repo and PRD | No. Memory points you at facts; it doesn't establish current requirements, implementation or grants. A remembered "migration was approved" is not the grant. |
| Written rules make a run safe | They communicate intent. Real restrictions, destination checks, budgets and observed evidence are the controls. |

---

## Vocabulary worth being precise about

- **Vacuous pass** — a pass that proves nothing because the failure couldn't be exercised, or the behaviour was absent.
- **Tracer bullet** — thinnest real path through the intended architecture.
- **Invariant** — a rule that must stay true (one confirmed booking per slot).
- **Provider boundary** — where your code would call an external service; where money starts.
- **Evidence pack** — inspectable artifacts supporting a claim about a *specific version and environment*.
- **Exit test** — a check that must pass before work leaves its loop or stage.
- **Human gate** — an action needing an authorised person's approval, at the time or via a prior grant.
- **AFK run** — a bounded period of agent work without active supervision.
- **Idempotent** — repeatable without extra unintended effects.

---

## Templates

### Slice specification

```
User action and visible result:
Included / excluded behaviour:
Affected components and contracts:
Data changes and compatibility requirements:
Dependencies and environment:
Acceptance criteria and important failure cases:
Verification method and evidence required:
Allowed actions, budgets and stopping conditions:
```

Write acceptance conditions that **can fail when the feature is missing**:

> "Submitting an available slot creates exactly one booking, preserves the selected time, and shows its confirmation after reload."

Plus: what happens for an unavailable slot, and for a failed save.

### Project agreement (PRD)

```
Product and intended users:
Problem and desired outcomes:
Success measures:
Scope and exclusions:
Constraints and relevant obligations:
Architecture choices and reasons:
Retained owner decisions and delegated authority:
Slice map and dependencies:
Recorded decisions, dates and rationale:
```

### Completion report

```
Outcome achieved:
Scope actually changed:
Branch and exact commit / artifact version:
Environment and relevant target identifiers:
Acceptance criteria: PASS / FAIL / BLOCKED / NOT RUN, with evidence
Tests: what was exercised, results, evidence locations
Independent reviews: reviewer, scope, findings, resolution
Security, data and provider-call checks for this change:
Usage and cost: provider evidence vs. internal estimate, any discrepancy
Known limitations and untested paths:
Database readiness, if relevant:
Deployment status AND separate live verification status:
Actions awaiting authority:
Next recommended action:
```

### Fresh-session kickoff

```
Read: <rules>, <PRD>, <slice spec>, <verified state>
Check: current branch, commit, relevant environment
Goal: <next observable outcome>
Already established: <facts with evidence references>
Open decisions or blockers: <list>
Authority and limits: <existing grants and retained decisions>
First action: <concrete next step>
Required exit evidence: <conditions and evidence>
```

### Unattended-run contract

```yaml
run_id: "<unique identifier>"
objective: "<observable user outcome>"
scope:
  included: ["<included capability>"]
  excluded: ["<out-of-scope capability>"]
references:
  project_rules: "<path>"
  prd: "<path>"
  slice_spec: "<path>"
  verified_state: "<path>"
workspace:
  branch: "<branch>"
  base_commit: "<commit>"
  allowed_environment: "<isolated target>"
authority:
  allowed_actions: ["<explicitly delegated action>"]
  reserved_actions: ["<action needing an owner decision>"]
  existing_grants: ["<scope and source of any applicable authorisation>"]
limits:
  duration: "<agreed maximum>"
  spending: "<amount and currency, or no paid calls>"
  retries: "<bounded retry policy>"
stop_when:
  - "A required action is outside granted authority"
  - "A limit is reached"
  - "A required target or permission cannot be verified"
  - "A new blocking product decision is required"
exit_tests: ["<observable acceptance condition>"]
required_evidence: ["<test, review, screenshot or other evidence>"]
final_deliverable: "<draft PR, report or other agreed result>"
```

Don't invent missing grants or unlimited budgets. A written contract is not a substitute for actual permission controls.

---

## Example slice map (teaching example, not a universal order)

| # | User outcome | Main dependency | Important proof |
|---|---|---|---|
| 1 | Book one available slot | test environment, minimal availability data | stored booking, correct confirmation, conflict handling |
| 2 | View my booking | existing booking, identity/access model | correct data, unauthorised reads prevented |
| 3 | Cancel my future booking | ownership and cancellation policy | persisted cancelled state, availability released |
| 4 | Receive a reminder | booking state, provider integration | correct recipient and timing, controlled provider calls |
| 5 | Reschedule my booking | existing booking, conflict rules | new time saved without losing the old booking on failure |

If payment is essential to a valid booking, it belongs in slice 1 or in a deliberately constrained unpaid pilot with an explicit recorded product decision. **Slice around real business meaning, not around what's easy to demo.**

---

## The 27 lessons as a one-line checklist

| # | Check |
|---|---|
| 1 | Inspect context, batch blocking questions, recommend choices, persist answers |
| 2 | Versioned PRD is the shared product agreement |
| 3 | Scope work as a complete user outcome across required layers |
| 4 | Verify a thin first path before expanding the architecture |
| 5 | Build the takeover packet from verified facts after the work |
| 6 | Carry continuity through committed code, decisions and state |
| 7 | Define enough scope, permissions and checks for the intended autonomy |
| 8 | One accountable lead; isolate concurrent changes and independent checking |
| 9 | Prefer a bounded improvement loop when it's sufficient |
| 10 | Share current scope, diff, evidence, status and budget in coordinated work |
| 11 | Set fences, budgets, stop conditions and exit tests before an unattended run |
| 12 | Prefer the simplest sequence, loop or graph that fits |
| 13 | Continue independent permitted work; stop blocked lanes and ungranted gates |
| 14 | Checks tied to the exact proposed commit |
| 15 | Distinguish local verification, deployment and live success |
| 16 | Prevent secret exposure through files, output, logs and process inspection |
| 17 | Isolate test destination, data, permissions and migration route |
| 18 | Validate a tool's real destination before it connects |
| 19 | Verify compatible DB additions before dependent code; never alter applied migrations |
| 20 | Get independent review of changes **and** running behaviour |
| 21 | Block unintended paid calls in tests; reconcile usage with provider records |
| 22 | Verify the intended feature is still usable and produces its required result |
| 23 | Right durable store for each kind of knowledge; resolve conflicts against authority |
| 24 | Convert failures into persistent lessons and enforceable controls |
| 25 | Package recurring procedures into skills with clear triggers |
| 26 | Allocate model effort by risk, difficulty and cost; separate builder/reviewer lanes |
| 27 | Respect retained owner decisions; execute the delegated work |

---

## If you only internalise five

1. **One source of truth** — PRD with decisions, rationale and dates. (2)
2. **Vertical slices, tracer first** — a complete journey through the real stack beats finished layers. (3, 4)
3. **Evidence that could have failed** — green checks in an environment incapable of the failure prove nothing. (21, 22)
4. **Guards at the boundary, before the first side effect** — destinations, permissions, paid calls, secrets. (16, 17, 18)
5. **Write the handover from what was verified, not what was expected.** (5, 6)
