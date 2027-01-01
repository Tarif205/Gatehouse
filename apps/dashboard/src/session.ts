/** Who is signed in. The cookie itself cannot be read here: only the server knows whose it is. */
import { NO_ANSWER } from "./data";

export type Me = { username: string; name: string };

/** Null when nobody is signed in. */
export async function whoAmI(): Promise<Me | null> {
  const r = await fetch("/auth/me");
  if (r.status === 401) return null;
  const me = await r.json().catch(() => null);
  if (!r.ok || !me) throw Error(NO_ANSWER);
  return me;
}

export const signIn = () => window.location.assign("/auth/sign-in");

/** Here and at the sign-in service. A full load of the next page leaves nothing of this one behind. */
export async function signOut() {
  const r = await fetch("/auth/sign-out", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  if (!r.ok) throw Error(NO_ANSWER);
  window.location.assign((await r.json()).next);
}

/** Takes away what Gatehouse knows about the developer's GitHub account. */
export async function forgetGithub() {
  const r = await fetch("/auth/github/forget", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  if (!r.ok) throw Error(NO_ANSWER);
}

/** Why the person is back on the sign-in page without being signed in. */
export const problemText = (search: string) => {
  const problem = new URLSearchParams(search).get("problem");
  if (problem === "unavailable") {
    return "The sign-in service does not answer. On this computer, run: docker start gatehouse-keycloak-1";
  }
  return problem ? "Signing in did not work. Please try again." : "";
};
