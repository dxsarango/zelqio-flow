/** What the delivery decision needs to know about the files of a candidate, judged from the diff and not from a branch name. */
export type ChangeRisk = "sensitive" | "low" | "reversible_experience" | "unknown";

/** Files of a candidate and, when the diff was read, the ones it gives an executable mode. */
export type ScannedFiles = string[] & { executable?: readonly string[] };

// Documentation and tests only. Deliberately narrow: anything else is not "low".
const lowPath = /^(?:[^/]+\.md|docs\/.*\.(?:md|txt)|(?:test|tests)\/[^.].*\.(?:ts|js|tsx|py))$/i;
const lowExcluded = /(?:^|\/)(?:setup|config|hooks|fixtures\/credentials)(?:[./]|$)/i;
// The original sensitive paths, anchored at the repository root.
const rootSensitive = /^(?:\.github\/|\.git|\.paseo|package(?:-lock)?\.json|.*(?:^|\/)(?:auth|security|payments?|migrations?)(?:[./_-]|$))/i;
// Build, dependency, CI and script files at any depth: they change what runs, whatever their directory.
const anyDepthSensitive: readonly RegExp[] = [
  /(?:^|\/)\.github\//i, /(?:^|\/)\.gitlab-ci\.yml$/i, /(?:^|\/)\.circleci\//i, /(?:^|\/)azure-pipelines\.ya?ml$/i, /(?:^|\/)\.husky\//i,
  /(?:^|\/)\.(?:gitmodules|gitattributes|npmrc)$/i, /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/i,
  /(?:^|\/)(?:Cargo\.(?:toml|lock)|go\.(?:mod|sum)|pyproject\.toml|poetry\.lock|Gemfile(?:\.lock)?|pom\.xml|build\.gradle(?:\.kts)?|Makefile)$/i,
  /(?:^|\/)requirements[^/]*\.txt$/i, /(?:^|\/)Dockerfile[^/]*$/i, /(?:^|\/)docker-compose[^/]*\.ya?ml$/i,
  /(?:^|\/)[^/]+\.(?:sh|ps1|bat|cmd|psm1)$/i,
];
const experiencePath = /^(?:client|ui|frontend)\/|\.css$/i;

/** Whether a Smart Review candidate touches the interface, which asks for a validation environment whatever else it changes. */
export function touchesExperience(files: readonly string[], mode: string): boolean {
  return mode === "smart_review" && files.some(path => experiencePath.test(path));
}

export function isSensitivePath(path: string): boolean {
  return rootSensitive.test(path) || anyDepthSensitive.some(pattern => pattern.test(path));
}

/**
 * Classifies a candidate. Smart Review and Autopilot keep a file they cannot classify "unknown", which sends it to review;
 * Auto Merge and Review First treat it as "low", as before. Only the sensitive set grew: a file that becomes executable is
 * sensitive whatever its path.
 */
export function classifyChange(files: ScannedFiles, mode: string): ChangeRisk {
  const executable = new Set(files.executable ?? []);
  const sensitive = files.some(path => isSensitivePath(path) || executable.has(path));
  const low = files.every(path => lowPath.test(path) && !lowExcluded.test(path));
  const experience = touchesExperience(files, mode);
  if (sensitive) return "sensitive";
  if (low) return "low";
  if (experience) return "reversible_experience";
  return mode === "smart_review" || mode === "autopilot" ? "unknown" : "low";
}

/**
 * Changed paths and the ones that gain an executable mode, read from `git diff --raw -z --no-renames`. The NUL-separated form
 * never quotes or escapes a path, so spaces, quotes, newlines and non-ASCII names are exact and match the file list.
 */
export function parseRawDiff(output: string): ScannedFiles {
  const tokens = output.split("\u0000");
  const files: ScannedFiles = [];
  const executable: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const meta = /^:(\d{6}) (\d{6}) \S+ \S+ [A-Z]\d*$/.exec(tokens[index] ?? "");
    if (!meta) continue;
    const path = tokens[++index];
    if (path === undefined || path === "") continue;
    files.push(path);
    if (meta[2] === "100755" && meta[1] !== "100755") executable.push(path);
  }
  return Object.assign(files, { executable });
}
