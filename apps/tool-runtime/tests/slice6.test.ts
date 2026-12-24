/**
 * Slice 6: "Alice confirms a risky action before it happens." (check 5)
 *
 * Check 5 has existed since slice 1 and failed closed, but no record ever set
 * `needsConfirmation`, so it had never been exercised against a real tool. HelpDesk now
 * has one that cannot be undone: close_my_ticket.
 *
 * The flow is the SDK's multi-round-trip. Round 1 returns "input required" carrying a
 * sealed confirmation; the client puts the question to the person; round 2 retries the same
 * call with the answer and the echoed state.
 *
 * What is proven here, rule by rule:
 *   - the action does not happen until a person has answered yes
 *   - the question names the exact action and the exact inputs
 *   - changing any input invalidates the confirmation
 *   - a confirmation expires, and cannot be used twice
 *   - a confirmation belongs to one customer and one tool
 *   - a client that cannot ask the person does not get the action
 *   - every one of those outcomes is written to an action record
 *
 * NOT proven, and not provable by a server: that a HUMAN answered. The protocol asks the
 * CLIENT to ask; a client that answers its own elicitation is indistinguishable from one
 * that asked a person. See test 11 for what is enforced instead.
 *
 * Each test says which side it proves - OURS or THE APP'S.
 */

import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { APP_KEY, asCustomer, callToolModern, HELPDESK_PORT, hd, runtime, startHelpDesk } from "./helpers.js";

let helpdesk: ChildProcess;
let rt: ReturnType<typeof runtime>;
let alicePass: string;

type Reply = { status: number; payload: Record<string, unknown> | null; raw: string };
const result = (r: Reply) => (r.payload?.result ?? {}) as Record<string, unknown>;
const isError = (r: Reply) => Boolean(result(r).isError);
const shown = (r: Reply) => String(((result(r).content ?? []) as { text?: string }[])[0]?.text ?? "");
/** The elicitation a round-1 reply asks for, if it asked for one. */
const asked = (r: Reply) => {
  const res = result(r);
  if (res.resultType !== "input_required") return undefined;
  const requests = res.inputRequests as Record<string, { params?: { message?: string } }>;
  return { message: requests?.confirm?.params?.message ?? "", state: String(res.requestState ?? "") };
};

/** The signature's bytes, decoded the way the SDK's codec decodes them. */
function signatureBytes(state: string): string {
  const mac = state.slice(state.lastIndexOf(".") + 1);
  return atob(mac.replaceAll("-", "+").replaceAll("_", "/"));
}

/**
 * Change the signature so the DECODED bytes differ - and assert that they do.
 *
 * The assertion is the point. Two earlier versions of this tamper were silently no-ops (see
 * test 9), and a tamper that is not a tamper turns a security test into a test that cannot
 * fail. If the arithmetic below is ever wrong again, this says so instead of the test
 * reporting a product bug that is not there.
 */
function tamperSignature(state: string): string {
  const dot = state.lastIndexOf(".");
  const mac = state.slice(dot + 1);
  const at = Math.floor(mac.length / 2); // the middle: every bit here is data
  const tampered = `${state.slice(0, dot + 1)}${mac.slice(0, at)}${mac[at] === "A" ? "B" : "A"}${mac.slice(at + 1)}`;
  expect(tampered, "the tamper changed nothing at all").not.toBe(state);
  expect(
    signatureBytes(tampered),
    "the tamper changed the text but not the decoded signature, so it is not a forgery",
  ).not.toBe(signatureBytes(state));
  return tampered;
}

/** Makes a ticket for Alice directly at the app, so there is something to close. */
async function ticketFor(owner: string, title = "To close"): Promise<number> {
  const res = await fetch(`http://localhost:${HELPDESK_PORT}/tickets`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${APP_KEY}`,
      "content-type": "application/json",
      ...(await asCustomer(owner)),
    },
    body: JSON.stringify({ title, description: "x" }),
  });
  return ((await res.json()) as { id: number }).id;
}

const aliceTicket = (title = "To close") => ticketFor("alice", title);

const askToClose = (ticketId: number, extra: Partial<Parameters<typeof callToolModern>[1]> = {}) =>
  callToolModern(rt.fetchHandler, {
    app: "helpdesk",
    pass: alicePass,
    tool: "close_my_ticket",
    args: { ticketId },
    canElicit: true,
    ...extra,
  }) as Promise<Reply>;

beforeAll(async () => {
  process.env.HELPDESK_BASE_URL = `http://localhost:${HELPDESK_PORT}`;
  await push();
  helpdesk = await startHelpDesk();
  rt = runtime();
  alicePass = await mintPass("alice", "helpdesk");
});

afterAll(async () => {
  await rt.close();
  await rt.sql.end();
  helpdesk.kill();
});

beforeEach(async () => {
  await hd.reset();
  await rt.sql`delete from confirmation_used`;
  await seed();
});

describe("slice 6 - confirming a risky action", () => {
  it("1. OURS: the action does not happen until it is confirmed", async () => {
    const id = await aliceTicket();
    await hd.clearLog();

    const round1 = await askToClose(id);
    const question = asked(round1);
    expect(question, "round 1 should ask, not act").toBeDefined();

    // Nothing was done: HelpDesk was not called and the ticket is still open.
    expect(await hd.requests()).toHaveLength(0);
    const tickets = (await hd.tickets()) as { id: number; closed?: boolean }[];
    expect(tickets.find((t) => t.id === id)?.closed).toBeFalsy();
  });

  it("2. OURS: the question names the exact action and the exact inputs", async () => {
    const id = await aliceTicket();
    const question = asked(await askToClose(id));

    expect(question?.message).toContain("Closes one of your HelpDesk tickets");
    expect(question?.message).toContain("cannot be undone");
    expect(question?.message).toContain(`ticketId: ${id}`); // the real value, not a placeholder
    expect(question?.message).toMatch(/has not happened yet/i);
  });

  it("3. OURS: answering yes performs the action, once", async () => {
    const id = await aliceTicket();
    const question = asked(await askToClose(id));

    const round2 = await askToClose(id, {
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      requestState: question?.state,
    });

    expect(isError(round2)).toBe(false);
    const tickets = (await hd.tickets()) as { id: number; closed?: boolean }[];
    expect(tickets.find((t) => t.id === id)?.closed).toBe(true);
  });

  it("4. OURS: answering no does NOT perform the action", async () => {
    const id = await aliceTicket();
    const question = asked(await askToClose(id));
    await hd.clearLog();

    const round2 = await askToClose(id, {
      inputResponses: { confirm: { action: "accept", content: { confirm: false } } },
      requestState: question?.state,
    });

    // It asks again rather than acting - a no is not a yes, and never becomes one.
    expect(isError(round2) || asked(round2) !== undefined).toBe(true);
    expect(await hd.requests()).toHaveLength(0);
    const tickets = (await hd.tickets()) as { id: number; closed?: boolean }[];
    expect(tickets.find((t) => t.id === id)?.closed).toBeFalsy();
  });

  it("5. OURS: declining or cancelling is not a yes either", async () => {
    const id = await aliceTicket();
    const question = asked(await askToClose(id));
    await hd.clearLog();

    for (const action of ["decline", "cancel"]) {
      const round2 = await askToClose(id, {
        inputResponses: { confirm: { action } },
        requestState: question?.state,
      });
      expect(isError(round2) || asked(round2) !== undefined, action).toBe(true);
    }
    expect(await hd.requests()).toHaveLength(0);
  });

  it("6. OURS: changing an input invalidates the confirmation", async () => {
    const first = await aliceTicket("first");
    const second = await aliceTicket("second");
    const question = asked(await askToClose(first));
    await hd.clearLog();

    // The person agreed to close ONE ticket. The same yes must not close a different one.
    const reused = await askToClose(second, {
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      requestState: question?.state,
    });

    expect(asked(reused)?.message ?? shown(reused)).toMatch(/details changed/i);
    expect(await hd.requests()).toHaveLength(0);
    const tickets = (await hd.tickets()) as { id: number; closed?: boolean }[];
    expect(tickets.find((t) => t.id === second)?.closed).toBeFalsy();
  });

  it("7. OURS: a confirmation cannot be used twice", async () => {
    const id = await aliceTicket();
    const question = asked(await askToClose(id));
    const answers = {
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      requestState: question?.state,
    };

    expect(isError(await askToClose(id, answers))).toBe(false);

    // Same sealed confirmation, same inputs, presented again.
    await hd.clearLog();
    const twice = await askToClose(id, answers);
    expect(isError(twice)).toBe(true);
    expect(shown(twice)).toMatch(/already been used/i);
    expect(await hd.requests()).toHaveLength(0);
  });

  it("7b. OURS: a confirmation expires", async () => {
    const id = await aliceTicket();
    // One second, so the real flow can be watched expiring. The codec is built per
    // connection, so the next call mints a short-lived confirmation.
    process.env.CONFIRMATION_TTL_SECONDS = "1";
    try {
      const question = asked(await askToClose(id));
      expect(question).toBeDefined();
      // Comfortably past the boundary, not just past the number. The codec's expiry has
      // whole-second granularity, so a one-second state is still good at 1.2s and gone by
      // 2.4s; waiting 1.6s made this test pass or fail at random.
      await new Promise((r) => setTimeout(r, 2600));
      await hd.clearLog();

      const late = await askToClose(id, {
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
        requestState: question?.state,
      });
      // An expired yes is not a yes: the action does not happen and we ask again.
      expect(asked(late)?.message).toMatch(/could not be verified/i);
      expect(await hd.requests()).toHaveLength(0);
      const tickets = (await hd.tickets()) as { id: number; closed?: boolean }[];
      expect(tickets.find((t) => t.id === id)?.closed).toBeFalsy();
    } finally {
      // delete, not "= undefined": assigning undefined stores the STRING "undefined".
      delete process.env.CONFIRMATION_TTL_SECONDS;
    }
  });

  it("8. OURS: another customer cannot use Alice's confirmation", async () => {
    // Bob's OWN ticket, deliberately. Pointing this at Alice's ticket proved nothing:
    // HelpDesk refuses to let Bob close someone else's ticket anyway (test 14), so the
    // test stayed green even with our customer binding removed - the app was doing the
    // work. Against a ticket Bob is allowed to close, only our binding can stop it.
    const bobsOwn = await ticketFor("bob", "Bob's own");
    const question = asked(await askToClose(bobsOwn));
    expect(question?.state, "Alice must get a real confirmation to replay").toBeTruthy();

    // And Bob is allowed to close, for the length of this test only. The seed denies him,
    // which means check 3 would refuse him before the confirmation was ever looked at -
    // so the test would pass with the binding removed and prove nothing about it. Access
    // is read fresh on every call (slice 3), so this takes effect immediately.
    await rt.sql`update access_setting set allowed = true
      where customer_id = 'bob' and tool_name = 'close_my_ticket'`;
    try {
      const bobPass = await mintPass("bob", "helpdesk");
      const asBob = (await callToolModern(rt.fetchHandler, {
        app: "helpdesk",
        pass: bobPass,
        tool: "close_my_ticket",
        args: { ticketId: bobsOwn },
        canElicit: true,
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
        requestState: question?.state,
      })) as Reply;

      // The sealed state is bound to Alice, so in Bob's connection it does not verify: he is
      // asked to confirm himself rather than being carried by her yes.
      const tickets = (await hd.tickets()) as { id: number; closed?: boolean }[];
      expect(tickets.find((t) => t.id === bobsOwn)?.closed, "Bob reused Alice's yes").toBeFalsy();
      expect(asked(asBob) ?? isError(asBob) ?? asBob.payload?.error).toBeTruthy();
    } finally {
      await rt.sql`update access_setting set allowed = false
        where customer_id = 'bob' and tool_name = 'close_my_ticket'`;
    }
  });

  it("8b. OURS: a confirmation for one action cannot be spent on another", async () => {
    // Two risky tools taking the SAME input are needed for this to mean anything. With one
    // confirming tool in the seed, "a different action" cannot be presented at all, and a
    // test would pass with the tool-name check deleted. So a second one exists for the
    // length of this test. Its path is never served by the fixture on purpose: if the
    // confirmation transferred, the app would be called and that is the failure we catch.
    await rt.sql`
      insert into capability_record
        (id, project_slug, version_id, tool_name, description, input_schema, connection_type,
         api_method, api_path, effect, needs_confirmation, safe_to_repeat, status,
         repeat_window_seconds, app_honours_request_id, identity_mechanism)
      select 'cap_reopen_tmp', project_slug, version_id, 'reopen_my_ticket',
             'Reopens one of your tickets.',
             ${JSON.stringify({
               type: "object",
               properties: { ticketId: { type: "integer" } },
               required: ["ticketId"],
               additionalProperties: false,
             })}::jsonb,
             connection_type, 'POST', '/tickets/reopen',
             'Reopens one of your HelpDesk tickets.', true, false, 'approved',
             repeat_window_seconds, app_honours_request_id, identity_mechanism
      from capability_record
      where project_slug = 'helpdesk' and tool_name = 'close_my_ticket' and status = 'approved'`;
    await rt.sql`
      insert into access_setting (id, version_id, customer_id, tool_name, allowed)
      select 'acc_reopen_tmp', id, 'alice', 'reopen_my_ticket', true
      from version where project_slug = 'helpdesk' and status = 'live'`;

    try {
      const id = await aliceTicket();
      const question = asked(await askToClose(id));
      expect(question?.state).toBeTruthy();
      await hd.clearLog();

      // Same person, same inputs, inside the lifetime, genuine confirmation - presented on
      // the OTHER risky action. The tool it was issued for is sealed inside it.
      const elsewhere = (await callToolModern(rt.fetchHandler, {
        app: "helpdesk",
        pass: alicePass,
        tool: "reopen_my_ticket",
        args: { ticketId: id },
        canElicit: true,
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
        requestState: question?.state,
      })) as Reply;

      expect(await hd.requests(), "the confirmation transferred to another action").toHaveLength(0);
      expect(asked(elsewhere)?.message).toMatch(/different action|could not be verified/i);

      // Nor does it carry across to another ticket on the tool it WAS issued for.
      const other = await aliceTicket("another of Alice's");
      const crossed = await askToClose(other, {
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
        requestState: question?.state,
      });
      const after = (await hd.tickets()) as { id: number; closed?: boolean }[];
      expect(after.find((t) => t.id === other)?.closed, "confirmation crossed tickets").toBeFalsy();
      expect(asked(crossed)?.message).toMatch(/changed|could not be verified/i);
    } finally {
      await rt.sql`delete from access_change where tool_name = 'reopen_my_ticket'`;
      await rt.sql`delete from access_setting where tool_name = 'reopen_my_ticket'`;
      await rt.sql`delete from capability_record where id = 'cap_reopen_tmp'`;
    }
  });

  it("9. OURS: a tampered or invented confirmation is refused", async () => {
    const id = await aliceTicket();
    const question = asked(await askToClose(id));
    // If the first question never arrived, every forged state below is built from
    // undefined and the test would be checking nothing. Fail here instead, loudly.
    expect(question?.state, "no first question, so this test cannot forge anything").toBeTruthy();
    await hd.clearLog();

    for (const state of [
      "v1.not-a-real-state.signature",
      `${question?.state}tampered`,
      // A real change to the SIGNATURE, every run.
      //
      // Twice now this case has been a no-op. First it replaced the final character with a
      // fixed "A", which did nothing whenever the signature already ended in "A". Then it
      // flipped the final character to "A", or to "B" when it was already "A" - and that
      // failed about one run in sixteen, which is the flake this test was known for.
      //
      // Why: the signature is HMAC-SHA256, 32 bytes in 43 base64url characters. 43 x 6 bits
      // carries 256 bits of data with two bits spare, so the FINAL character holds only four
      // data bits and its low two bits are padding the decoder throws away. "A" and "B"
      // differ only in those bits, so "A" -> "B" produced a different string that decodes to
      // the SAME signature. The confirmation was genuine, the runtime rightly performed the
      // action, and the test called that a forgery reaching the app. Measured: 25 of 320
      // minted states still verified after that tamper; 0 of 320 did after this one.
      //
      // So tamper in the middle of the signature, where every bit is data - and prove it,
      // below, rather than trusting this comment.
      tamperSignature(question?.state ?? ""),
    ]) {
      const res = await askToClose(id, {
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
        requestState: state,
      });
      // Not "did the answer mention a bad state": the re-ask carries the word
      // "requestState" itself, so a loose match here passes even when the forgery is
      // ACCEPTED. Assert the two things that actually matter instead: the forged yes
      // did not count, and we are asking again for THIS action.
      // The security-critical property first, and unconditionally: whatever shape the
      // answer takes, the forged yes must not have reached the app. Asserted per case, so
      // a failure names the case that got through instead of being masked by the next.
      // The message carries the requests themselves. Twice this failure has been investigated
      // without knowing WHICH request arrived, which is the difference between "a forgery was
      // accepted" and "the create from earlier was logged late" - opposite conclusions.
      const seen = await hd.requests();
      expect(
        seen,
        `forged state ...${state.slice(-8)} reached the app: ${JSON.stringify(seen)}`,
      ).toHaveLength(0);
      const tickets = (await hd.tickets()) as { id: number; closed?: boolean }[];
      expect(tickets.find((t) => t.id === id)?.closed, "the ticket was closed").toBeFalsy();

      // Then the behaviour we want: ask again rather than fail silently.
      const ask = asked(res);
      expect(
        ask,
        `a forged confirmation must ask again, got ${JSON.stringify(res.payload).slice(0, 200)}`,
      ).toBeDefined();
      expect(ask?.message).toMatch(/could not be verified/i);
      // The fresh question carries a new sealed state, not the forged one.
      expect(ask?.state).not.toBe(state);
    }

    // Rule 5: every attempt on a risky action is written down, forgeries included. The
    // SDK would have answered a rejecting verify hook with a protocol error before our
    // handler ran, and nothing would have been recorded - so the hook reports an invalid
    // confirmation to the handler rather than throwing.
    const rows = await rt.sql`
      select outcome, app_called, detail from action_record
      where tool_name = 'close_my_ticket' and outcome = 'refused'`;
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows.every((r) => r.app_called === false)).toBe(true);
    expect(rows.some((r) => /could not be verified/i.test(String(r.detail)))).toBe(true);
  });

  it("10. OURS: a client that cannot ask the person does not get the action", async () => {
    const id = await aliceTicket();
    await hd.clearLog();

    const res = await askToClose(id, { canElicit: false });

    // The action does not happen. The SDK answers with a protocol error naming the
    // capability it needed, rather than our text - which is why the attempt is recorded
    // before we return.
    expect(JSON.stringify(res.payload)).toMatch(/elicitation/i);
    expect(await hd.requests()).toHaveLength(0);
    const tickets = (await hd.tickets()) as { id: number; closed?: boolean }[];
    expect(tickets.find((t) => t.id === id)?.closed).toBeFalsy();

    const rows = await rt.sql`
      select outcome, app_called, detail from action_record
      where tool_name = 'close_my_ticket' order by created_at desc limit 1`;
    expect(rows[0]).toMatchObject({ outcome: "refused", app_called: false });
  });

  it("11. OURS: confirmation is never a tool input, so the assistant cannot supply it", async () => {
    // This is the enforceable half of "only the person confirms". The assistant cannot
    // confirm by calling the tool differently: a confirmation-shaped argument is rejected
    // by the tool's own schema, and the real confirmation only ever arrives as sealed
    // state the assistant cannot mint.
    const id = await aliceTicket();
    const res = await callToolModern(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "close_my_ticket",
      args: { ticketId: id, confirm: true, confirmed: true },
      canElicit: true,
    });

    expect(JSON.stringify(res.payload)).toMatch(/validation|additional|not allowed|unexpected/i);
    const tickets = (await hd.tickets()) as { id: number; closed?: boolean }[];
    expect(tickets.find((t) => t.id === id)?.closed).toBeFalsy();

    // And the tool's declared inputs never mention confirmation at all.
    const schema = await rt.sql`
      select input_schema from capability_record where tool_name = 'close_my_ticket' limit 1`;
    expect(JSON.stringify((schema[0] as { input_schema: unknown }).input_schema)).not.toMatch(/confirm/i);
  });

  it("12. OURS: both the asking and the doing are written down", async () => {
    const id = await aliceTicket();
    const question = asked(await askToClose(id));
    await askToClose(id, {
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      requestState: question?.state,
    });

    const rows = await rt.sql`
      select outcome, app_called, checks from action_record
      where tool_name = 'close_my_ticket' order by created_at asc`;
    expect(rows).toHaveLength(2);

    // Round 1: refused for want of confirmation, app not called, and check 5 says why.
    const first = rows[0] as { outcome: string; app_called: boolean; checks: unknown };
    expect(first.outcome).toBe("refused");
    expect(first.app_called).toBe(false);
    const checks = first.checks as { check: string; passed: boolean }[];
    expect(checks.find((c) => c.check === "confirmation")?.passed).toBe(false);

    // Round 2: done.
    expect(rows[1]).toMatchObject({ outcome: "success", app_called: true });
  });

  it("13. OURS: a tool that needs no confirmation is not made to ask", async () => {
    // The flow must not leak onto ordinary tools.
    const res = await callToolModern(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "No confirmation needed", description: "x" },
      canElicit: true,
    });
    expect(asked(res as Reply)).toBeUndefined();
    expect(isError(res as Reply)).toBe(false);
  });

  it("14. APP'S rule: HelpDesk still refuses to close someone else's ticket", async () => {
    // Our confirmation does not replace the app's own checks.
    const id = await aliceTicket();
    const direct = await fetch(`http://localhost:${HELPDESK_PORT}/tickets/close`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${APP_KEY}`,
        "content-type": "application/json",
        ...(await asCustomer("bob")),
      },
      body: JSON.stringify({ ticketId: id }),
    });
    expect(direct.status).toBe(403);
  });
});
