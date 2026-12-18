/**
 * Builds and sends the request to the developer's app.
 *
 * This is the ONE place that knows how an app is reached. Blueprint section 16.4 and
 * 04 section 9: the connection type decides - `http` now, `adapter` in Phase 2 - so
 * keep this file swappable and never spread calling details into the handlers.
 *
 * Nothing here knows what a ticket is. Method, path and identity all come from the record.
 */
import { request } from "undici";
import type { IdentityMechanism } from "@packages/shared";
import type { LiveTool, Project } from "./tool-loader.js";

export type AppCallResult =
  | { kind: "success"; status: number; body: unknown }
  | { kind: "app_error"; status: number; body: unknown }
  | { kind: "unavailable"; detail: string };

export async function callApp(args: {
  project: Project;
  record: LiveTool;
  appKey: string;
  customerId: string;
  inputs: Record<string, unknown>;
}): Promise<AppCallResult> {
  const { project, record, appKey, customerId, inputs } = args;
  const identity = record.identityMechanism as IdentityMechanism;

  const headers: Record<string, string> = {
    authorization: `Bearer ${appKey}`,
    "content-type": "application/json",
  };
  // Identity comes from the pass, put on the wire the way THIS app expects (open item B1).
  headers[identity.name.toLowerCase()] = customerId;

  const hasBody = record.apiMethod !== "GET" && record.apiMethod !== "DELETE";
  const url = new URL(record.apiPath, project.apiBaseUrl);
  if (!hasBody) for (const [k, v] of Object.entries(inputs)) url.searchParams.set(k, String(v));

  try {
    const res = await request(url, {
      method: record.apiMethod,
      headers,
      body: hasBody ? JSON.stringify(inputs) : undefined,
      headersTimeout: 10_000,
      bodyTimeout: 10_000,
    });
    const text = await res.body.text();
    const body: unknown = text ? JSON.parse(text) : null;
    if (res.statusCode >= 200 && res.statusCode < 300) {
      return { kind: "success", status: res.statusCode, body };
    }
    return { kind: "app_error", status: res.statusCode, body };
  } catch (err) {
    // undici wraps connection errors and often leaves message empty; keep code and cause.
    const e = err as { message?: string; code?: string; cause?: unknown };
    const parts = [e.code, e.message, e.cause ? String(e.cause) : ""].filter(Boolean);
    return { kind: "unavailable", detail: parts.join(" | ") || String(err) };
  }
}
