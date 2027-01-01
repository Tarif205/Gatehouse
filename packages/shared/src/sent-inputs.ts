/**
 * Where in the request each input of a tool is sent: in the address (`?id=7`) or in the body.
 *
 * It depends on the method, unless the app's own code looks for an input in the other place. Our
 * reading of the code says so (the worker's inputs-read.ts), never the AI, and it is kept with the
 * tool. Nobody can send it along with a call.
 */
export type InputPlace = "query" | "body";
/** Only the inputs that do not go to the usual place. Null or nothing in it: all of them do. */
export type InputPlaces = Record<string, InputPlace>;

/** Where an input goes when nothing else is known about it. */
export const usualPlace = (method: string): InputPlace => (/^(GET|DELETE)$/.test(method) ? "query" : "body");

/** A GET never has a body: apps, and servers in between, drop it or refuse the call. */
export const canHaveBody = (method: string) => method !== "GET";

export function placeOf(name: string, method: string, places: InputPlaces | null | undefined): InputPlace {
  const place = places?.[name];
  if (place === "query" || (place === "body" && canHaveBody(method))) return place;
  return usualPlace(method);
}

/** `body` is undefined when the app expects none. An app that reads one gets it, also with nothing in it. */
export function splitInputs(
  method: string,
  inputs: Record<string, unknown>,
  places: InputPlaces | null | undefined,
): { query: [string, unknown][]; body: Record<string, unknown> | undefined } {
  const all = Object.entries(inputs);
  const isIn = (place: InputPlace) => all.filter(([name]) => placeOf(name, method, places) === place);
  const names = Object.keys(places ?? {});
  const readsBody =
    usualPlace(method) === "body" || names.some((name) => placeOf(name, method, places) === "body");
  return { query: isIn("query"), body: readsBody ? Object.fromEntries(isIn("body")) : undefined };
}
