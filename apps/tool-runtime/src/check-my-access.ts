/**
 * What a customer meets who may not use any tool yet. An empty list says nothing: many assistants
 * then behave as if nothing is connected. So the list has one built-in tool instead, which tells
 * the customer that they have no access yet and whom to ask.
 *
 * It is ours, not the app's: it never contacts the app, takes no inputs, gives no access, and names
 * no tool that the customer may not use.
 */
import type { Project } from "./tool-loader.js";

/** Marks it in the list, because a developer's own tool could have the same name. */
export const BUILT_IN_META = { "com.gatehouse/built-in": true };

/** An app's own tool keeps its name; ours gives way. */
export function builtInName(taken: string[]): string {
  let name = "check_my_access";
  while (taken.includes(name)) name = `gatehouse_${name}`;
  return name;
}

export const builtInDescription = (app: string) =>
  `Use this first. The customer has no access to the tools of ${app} yet. This says so, and whom to ask for access.`;

export const noAccessMessage = (project: Pick<Project, "name" | "ownerContact">) =>
  `You have no access yet to the tools of ${project.name}. To ask for access, contact ` +
  (project.ownerContact
    ? `the owner of ${project.name}: ${project.ownerContact}`
    : `the owner of ${project.name}.`);

/** An assistant can still hold the old list after access was given. */
export const hasAccessMessage = (app: string) =>
  `You have access to tools of ${app} now. If your assistant does not show them, connect it again.`;
