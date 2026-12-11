import { normalizeProjectKey } from "../shared/project-key";
import type { CoordinationLocation } from "../shared/coordination";
import type { RunRecord } from "../shared/runs";
import type { GitDelivery } from "./git-delivery";

export interface CoordinationWorkspaceEntry {
  id: string;
  workspaceDirectory?: string;
  projectRootPath?: string | null;
  workspaceKind?: string;
  projectKind?: string;
}

export interface CoordinationContext {
  location: CoordinationLocation;
  repository?: string;
  recoveryProject?: string;
}

export async function inspectCoordinationContext(
  git: Pick<GitDelivery, "workspaceRepository">,
  runs: readonly RunRecord[],
  cwd: string,
  project: string,
  entry?: CoordinationWorkspaceEntry,
  offerRecovery = false,
): Promise<CoordinationContext> {
  const matches = (a: string, b: string) => normalizeProjectKey(a) === normalizeProjectKey(b);
  const recordsAt = (path: string) => runs.filter(run => run.gitPlan?.cwd && matches(run.gitPlan.cwd, path));
  const found = await git.workspaceRepository(cwd);
  const records = runs.filter(run => run.gitPlan?.cwd && (matches(run.gitPlan.cwd, cwd) ||
    ("cwd" in found && found.cwd !== undefined && matches(run.gitPlan.cwd, found.cwd))));
  const retired = records.filter(run => run.delivery?.retired);
  if (retired.length) {
    if (offerRecovery && !matches(project, cwd)) {
      const original = await git.workspaceRepository(project);
      if (original.kind === "git" && matches(original.cwd, original.root) &&
          ![...recordsAt(project), ...recordsAt(original.cwd)].some(run => run.delivery?.retired) &&
          retired.every(run => matches(run.projectKey ?? run.cwd, project) &&
            run.gitPlan!.repository === original.repository && (!entry || run.gitPlan!.workspaceId === entry.id))) {
        return { location: "retired", recoveryProject: normalizeProjectKey(project) };
      }
    }
    return { location: "retired" };
  }
  if (found.kind === "inaccessible" || found.kind === "unverifiable") return { location: found.kind };
  const managed = entry?.workspaceKind === "worktree" || records.length > 0;
  if (found.kind === "directory") {
    return { location: !managed && entry?.projectKind !== "git" && matches(cwd, project) ? "directory" : "unverifiable" };
  }
  if (records.some(run => run.gitPlan!.repository !== found.repository ||
      (entry && run.gitPlan!.workspaceId !== undefined && run.gitPlan!.workspaceId !== entry.id))) return { location: "unverifiable" };
  if (managed && (!found.linked || !matches(found.cwd, found.root))) return { location: "unverifiable" };
  if (!matches(cwd, project)) {
    const original = await git.workspaceRepository(project);
    if (original.kind !== "git" || original.repository !== found.repository) return { location: "unverifiable" };
  }
  return { location: managed ? "managed" : "worktree", repository: found.repository };
}

export interface CoordinationProject {
  key: string;
  name: string | null;
  cwd: string;
}

/** The directory and project of one workspace Paseo has open. Both come from Paseo, never from the caller. */
export function coordinationWorkspace(
  entries: readonly CoordinationWorkspaceEntry[],
  workspaceId: string,
): { key: string; cwd: string } | undefined {
  const entry = entries.find(item => item.id === workspaceId);
  if (!entry?.workspaceDirectory || !entry.projectRootPath) return undefined;
  const key = normalizeProjectKey(entry.projectRootPath);
  return key.length > 400 || entry.workspaceDirectory.length > 1024 ? undefined : { key, cwd: entry.workspaceDirectory };
}

/** One entry per project Paseo has open, named and sorted. A coordination only starts in one of these directories. */
export function coordinationProjects(
  entries: ReadonlyArray<{ projectRootPath?: string | null; projectDisplayName?: string | null }>,
): CoordinationProject[] {
  const known = new Map<string, CoordinationProject>();
  for (const entry of entries) {
    const cwd = entry.projectRootPath;
    if (!cwd) continue;
    const key = normalizeProjectKey(cwd);
    if (key.length > 400 || known.has(key)) continue;
    known.set(key, { key, cwd, name: entry.projectDisplayName?.slice(0, 200) || null });
  }
  return [...known.values()].sort((a, b) => (a.name ?? a.key).localeCompare(b.name ?? b.key)).slice(0, 200);
}
