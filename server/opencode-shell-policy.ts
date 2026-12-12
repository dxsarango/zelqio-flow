import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Experimental and off unless the operator turns it on: refuses, for a delegated OpenCode worker, the shell commands that
 * duplicate its native grep, glob and read tools, so the worker gets an immediate refusal instead of waiting hours for a
 * person. It only ever adds deny rules. Aliases (sls, gci, ls, dir) are not listed and keep asking.
 */
export const DUPLICATED_SHELL_COMMANDS = ["rg", "grep", "Select-String", "findstr", "Test-Path", "Get-ChildItem"] as const;

export const SHELL_DENY_INSTRUCTION = `\n\nThese shell commands are refused for this task, also inside pipelines and conditions: ${DUPLICATED_SHELL_COMMANDS.join(", ")}. ` +
  "Use your grep, glob and read tools instead (read also lists a directory). Do not retry a refused command. If the task cannot be done without one, say so in your report.";

const plain = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * The bash rules to add, or undefined when adding any could loosen what the owner configured. Paseo merges the creation's
 * options over the configured ones, objects key by key and anything else replaced: sending an object over a configured
 * string such as `"deny"` would drop that deny. Nothing is added either when the owner already set one of these patterns.
 * `configured` is the daemon's `providers.opencode` entry.
 */
export function shellDenyRules(configured: unknown): Record<string, "deny"> | undefined {
  if (configured !== undefined && configured !== null && !plain(configured)) return undefined;
  const entry = (configured ?? {}) as Record<string, unknown>;
  const options = entry.options ?? entry.params;
  if (options !== undefined && !plain(options)) return undefined;
  const permission = (options as Record<string, unknown> | undefined)?.permission;
  if (permission !== undefined && !plain(permission)) return undefined;
  const bash = (permission as Record<string, unknown> | undefined)?.bash;
  if (bash !== undefined && !plain(bash)) return undefined;
  const patterns = DUPLICATED_SHELL_COMMANDS.map(command => `${command} *`);
  // All or nothing: a pattern the owner already set is their choice, and a partial set would make the instruction false.
  if (patterns.some(pattern => Object.hasOwn(bash ?? {}, pattern))) return undefined;
  return Object.fromEntries(patterns.map(pattern => [pattern, "deny" as const]));
}

/** The operator's opt-in, kept in the plugin state. Absent, unreadable or anything but `true` means off. */
export async function shellDenyEnabled(directory: string): Promise<boolean> {
  try {
    const file = join(directory, "experiments.json");
    if (!(await lstat(file)).isFile()) return false;
    return (JSON.parse(await readFile(file, "utf8")) as { opencodeShellDeny?: unknown }).opencodeShellDeny === true;
  } catch {
    return false;
  }
}
