import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";

export class ExecutableNotFoundError extends Error {
  constructor(readonly command: string) {
    super(`${command} was not found in PATH; the bare command name is never used as a fallback`);
  }
}

const samePath = (platform: NodeJS.Platform, a: string, b: string) =>
  platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

function isFile(path: string, platform: NodeJS.Platform) {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Every absolute match for `command` along PATH, in PATH order. Relative and empty entries (the working directory) are skipped. */
export function pathCandidates(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const key = Object.keys(env).find(name => name.toLowerCase() === "path");
  const entries = (key ? env[key] ?? "" : "").split(platform === "win32" ? ";" : delimiter);
  const file = platform === "win32" ? command + ".exe" : command;
  const found: string[] = [];
  for (const raw of entries) {
    const entry = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!entry || !isAbsolute(entry)) continue;
    const candidate = join(entry, file);
    if (isFile(candidate, platform)) found.push(candidate);
  }
  return found;
}

/**
 * Resolves commands to absolute paths using PATH only, once per command. The working directory of the child is never
 * searched: a candidate that lives in the cwd of the call is skipped. Failing to resolve is an error, never a bare name.
 */
export function executableResolver(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform) {
  const cache = new Map<string, string[]>();
  return (command: string, cwd: string): string => {
    let candidates = cache.get(command);
    if (!candidates) {
      candidates = pathCandidates(command, env, platform);
      if (candidates.length) cache.set(command, candidates);
    }
    const chosen = candidates.find(candidate => !samePath(platform, join(candidate, ".."), cwd));
    if (!chosen) throw new ExecutableNotFoundError(command);
    return chosen;
  };
}
