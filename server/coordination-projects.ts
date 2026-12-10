import { normalizeProjectKey } from "../shared/project-key";

export interface CoordinationProject {
  key: string;
  name: string | null;
  cwd: string;
}

/** The directory and project of one workspace Paseo has open. Both come from Paseo, never from the caller. */
export function coordinationWorkspace(
  entries: ReadonlyArray<{ id: string; workspaceDirectory?: string; projectRootPath?: string | null }>,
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
