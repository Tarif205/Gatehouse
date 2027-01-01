/**
 * Slice 17: how Next.js makes an address out of folders, and for which addresses its middleware runs.
 *
 * What these tests prove:
 *   - an address is the one that Next itself would answer to, and what has none says why
 *   - a `matcher` counts for the same addresses as in Next. The table was made with the library that Next
 *     uses for it, path-to-regexp 6.3.0, and compared with that for thousands of other matchers
 *   - a pattern that is written badly on purpose takes no time, and one we do not follow may always be met
 */
import { describe, expect, it } from "vitest";
import { appAddress, mayRunFor, pagesAddress, withSlash } from "../src/next-address.js";

describe("the address of a file", () => {
  it.each([
    ["", "/"],
    ["api/orders", "/api/orders"],
    ["api/orders/[id]", "/api/orders/{id}"],
    ["api/orders/[id]/items/[itemId]", "/api/orders/{id}/items/{itemId}"],
    ["(shop)/api/orders", "/api/orders"],
    ["api/(new)/(two)/orders", "/api/orders"],
    ["api/@side/orders", "/api/orders"],
    ["api/%5Forders", "/api/_orders"],
    ["api/orders.json", "/api/orders.json"],
    ["_lib/orders", "private"],
    ["api/_orders", "private"],
    ["api/[...path]", "many"],
    ["api/[[...path]]", "many"],
    ["api/(.)orders", "intercepts"],
    ["api/(..)orders", "intercepts"],
    ["api/(..)(..)orders", "intercepts"],
    ["api/(...)orders", "intercepts"],
    ["api/two words", "odd"],
    ["api/orders*", "odd"],
    ["api/[id].json", "odd"],
    ["api/%20", "odd"],
  ])("app/%s/route.ts: %s", (folders, expected) => {
    const got = appAddress(folders === "" ? [] : folders.split("/"));
    expect(typeof got === "string" ? got : got.why).toBe(expected);
  });
  it.each([
    ["api/index", "/api"],
    ["api/orders", "/api/orders"],
    ["api/orders/index", "/api/orders"],
    ["api/index/orders", "/api/index/orders"],
    ["api/orders/[id]", "/api/orders/{id}"],
    ["api/[...path]", "many"],
    ["api/[id].json", "odd"],
  ])("pages/%s.ts: %s", (parts, expected) => {
    const got = pagesAddress(parts.split("/"));
    expect(typeof got === "string" ? got : got.why).toBe(expected);
  });
  it.each([
    ["/api/orders", "/api/orders/"],
    ["/api/orders/{id}", "/api/orders/{id}/"],
    ["/api/orders.json", "/api/orders.json"],
    ["/.well-known/app", "/.well-known/app"],
    ["/", "/"],
  ])("with a slash at the end, %s is %s", (path, expected) => {
    expect(withSlash(path)).toBe(expected);
  });
});

describe("the addresses a matcher is for", () => {
  const AT =
    "/ /api /api/health /api/orders /api/orders/new /api/orders/{id} /api/orders/{id}/items /fr/x /shop/{id} /logo.png";
  it.each([
    ["/", "1000000000"],
    ["/api/:path*", "0111111000"],
    ["/api/:path+", "0011111000"],
    ["/api/orders/:id", "0000110000"],
    ["/api/orders/:id?", "0001110000"],
    ["/api/orders/:id(\\d+)", "0000010000"],
    ["/api/orders/:id(\\d{1,3})", "0000010000"],
    ["/api/orders/(new|old)", "0000110000"],
    ["/api/orders{/:id}?", "0001110000"],
    ["/api{/:b}*", "0111111000"],
    ["/:lang(en|fr)/:rest*", "0000000100"],
    ["/(api|trpc)(.*)", "0111111000"],
    ["/((?!api).*)", "1000000111"],
    ["/((?!api/).*)", "1100000111"],
    ["/((?!api|_next/static|_next/image|favicon.ico).*)", "1000000111"],
    ["/((?!.*\\..*|_next).*)", "1111111110"],
    ["/((?!.+\\.[\\w]+$|_next).*)", "1111111110"],
    ["/((?!api/orders/new$).*)", "1111011111"],
    ["/((?!api/orders/\\d+$).*)", "1111111111"],
    ["/((?!api/orders/[a-z]).*)", "1111011111"],
    ["/((?!api/.+/items).*)", "1111110111"],
    ["/api/:path((?!health).*)", "0001111000"],
    ["/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|png)).*)", "1111111110"],
    ["/shop/([^/.]*)", "0000000010"],
    ["/api/orders/:id((?!new$)[^/]+)", "0000010000"],
    ["/api/orders/", "0000000000"],
    ["/API/orders", "0000000000"],
    ["/:a/:b", "0011000110"],
    ["/(.*)", "1111111111"],
    ["/([a-z]{2})/x", "0000000100"],
    ["/api\\/health", "0010000000"],
    ["/:file.png", "0000000001"],
    ["/:path", "0100000001"],
    ["/([a-z]+)", "0100000000"],
    ["/([a-z]?)", "1000000000"],
    ["/([a-z]{2,})", "0100000000"],
    ["/((?=api).*)", "0111111000"],
    ["/api/(health\\)?)", "0010000000"],
    ["/api/orders.:ext?", "0001000000"],
    ["/api{/orders}?", "0101000000"],
    // The start of an address is never in the middle of it, whatever {id} is.
    ["/api/orders/(^new)", "0000000000"],
    // One order may have a number that is longer, so these may run for it.
    ["/api/orders/((?!.{1,3}$).*)", "0000011000"],
    ["/api/orders/((?!.$).*)", "0000111000"],
  ])("%s", (matcher, expected) => {
    const got = AT.split(" ").map((a) => (mayRunFor(matcher, a) ? "1" : "0"));
    expect(got.join("")).toBe(expected);
  });
  it.each([
    ["it looks back", "/(?<=x)y"],
    ["it looks back in the middle", "/((?<=x)y)"],
    ["a group has a name", "/(?<id>a)"],
    ["a group in the middle has a name", "/((?<id>a)b)"],
    ["a class of letters we do not know", "/(\\p{L}+)"],
    ["a sign we do not know", "/api/(\\bx)"],
    ["a name is missing", "/:"],
    ["brackets that are never closed", "/((?!api).*"],
    ["brackets that end in a list of letters", "/((a[)]))"],
    ["brackets that end too early", "/([(])x)"],
    ["a brace that is never closed", "/api{/:id(\\d+)"],
    ["nothing to repeat", "/(*)"],
    ["more times than we count", "/(a{1000})"],
  ])("one that we do not follow may be met: %s", (_why, matcher) => {
    expect(mayRunFor(matcher, "/api/orders")).toBe(true);
  });
  it("an address with a slash at its end is the same one", () => {
    expect(mayRunFor("/api/orders", "/api/orders/")).toBe(true);
    expect(mayRunFor("/api/orders/:id", "/api/orders/{id}/")).toBe(true);
    expect(mayRunFor("/api/orders/:id", "/api/orders/")).toBe(false);
  });
  it("a pattern inside of itself many times is worked out once for each place", () => {
    const from = Date.now();
    expect(mayRunFor("/((?:(?:(?:(?:a*)*)*)*)*b)", `/${"a".repeat(60)}`)).toBe(false);
    expect(Date.now() - from).toBeLessThan(1000);
  });
  it("a pattern that never ends in a browser's own engine ends here", () => {
    const long = `/${"a".repeat(900)}`;
    const from = Date.now();
    expect(mayRunFor("/((?:a*)*b)", long)).toBe(false);
    expect(mayRunFor("/((?:a|a?)+b)", long)).toBe(false);
    expect(mayRunFor("/(.*.*.*.*.*.*b)", long)).toBe(false);
    expect(Date.now() - from).toBeLessThan(3000);
    // Longer than anybody writes one, and nobody works it out.
    expect(mayRunFor(`/(${"a?".repeat(1000)}b)`, "/a")).toBe(true);
  });
});
