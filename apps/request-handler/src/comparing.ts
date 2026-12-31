/** Is a tool in a draft still the same thing as the live tool with its name? */

/** The fields that decide whether the permission question has changed (blueprint 8.8). */
export type ComparedTool = {
  tool_name: string;
  api_method: string;
  api_path: string;
  effect: string;
  needs_confirmation: boolean;
  safe_to_repeat: boolean;
  connection_type: string;
};

/**
 * Has anything changed that should reset access?
 *
 * Description and inputs are deliberately NOT compared: a clearer description does not
 * change who should be allowed to use a tool. Operation, effect and risk are.
 */
export function accessRelevantChange(before: ComparedTool, after: ComparedTool): boolean {
  return (
    before.api_method !== after.api_method ||
    before.api_path !== after.api_path ||
    before.effect !== after.effect ||
    before.needs_confirmation !== after.needs_confirmation ||
    before.safe_to_repeat !== after.safe_to_repeat ||
    // How the app is reached is part of what the tool does, so a switch between an HTTP
    // call and a Phase 2 adapter resets access too.
    before.connection_type !== after.connection_type
  );
}
