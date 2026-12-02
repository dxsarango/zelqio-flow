/**
 * Canonical key of a project: the workspace directory as Paseo reports it. Backslashes become slashes, repeated and
 * trailing slashes go, and a Windows path (drive letter or UNC) is lowercased because that file system ignores case.
 * It does not touch the file system, so the same directory always gives the same key.
 */
export function normalizeProjectKey(directory: string): string {
  let path = directory.trim().replace(/^[\\/]{2}\?[\\/]/, "").replace(/\\/g, "/");
  const windows = /^[A-Za-z]:/.test(path) || path.startsWith("//");
  path = path.replace(/(?!^\/\/)[/]{2,}/g, "/");
  if (path.length > 1 && !/^[A-Za-z]:\/$/.test(path)) path = path.replace(/\/+$/, "");
  if (/^[A-Za-z]:$/.test(path)) path += "/";
  return windows ? path.toLowerCase() : path;
}