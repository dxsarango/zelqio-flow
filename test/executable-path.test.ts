import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExecutableNotFoundError, executableResolver, pathCandidates } from "../server/executable-path";
import { GitCommandError, runGitCommand } from "../server/git-runner";

const platform = process.platform;
const fileName = (command: string) => platform === "win32" ? command + ".exe" : command;
const folders: string[] = [];

async function layout() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "zelqio-path-test-")));
  folders.push(root);
  const make = async (...parts: string[]) => {
    const dir = join(root, ...parts);
    await mkdir(dir, { recursive: true });
    return dir;
  };
  const plant = async (dir: string, command: string) => {
    const file = join(dir, fileName(command));
    await writeFile(file, "not a real program");
    await chmod(file, 0o755);
    return file;
  };
  return { root, make, plant };
}

afterEach(async () => {
  for (const path of folders.splice(0)) await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("resolving git and gh from PATH only", () => {
  it("never chooses a binary planted in the working directory, even when PATH lists that directory first", async () => {
    const { make, plant } = await layout();
    const worktree = await make("worktree");
    const system = await make("system", "bin");
    await plant(worktree, "git");
    const real = await plant(system, "git");
    const resolve = executableResolver({ PATH: [worktree, system].join(delimiter) }, platform);
    expect(resolve("git", worktree)).toBe(real);
  });

  it("skips empty and relative entries, which are searched relative to the working directory", async () => {
    const { make, plant } = await layout();
    const worktree = await make("worktree");
    const system = await make("system");
    await plant(worktree, "gh");
    await plant(await make("worktree", "tools"), "gh");
    const real = await plant(system, "gh");
    const path = ["", ".", "tools", join("worktree", "tools"), system].join(delimiter);
    expect(pathCandidates("gh", { PATH: path }, platform)).toEqual([real]);
  });

  it("fails with a clear error instead of falling back to the bare name when only the working directory has the binary", async () => {
    const { make, plant } = await layout();
    const worktree = await make("worktree");
    await plant(worktree, "git");
    const resolve = executableResolver({ PATH: ["", worktree].join(delimiter) }, platform);
    expect(() => resolve("git", worktree)).toThrow(ExecutableNotFoundError);
    expect(() => resolve("git", worktree)).toThrow(/git was not found in PATH/);
    expect(() => executableResolver({ PATH: "" }, platform)("gh", worktree)).toThrow(/gh was not found in PATH/);
  });

  it("resolves once and keeps the absolute path for later calls", async () => {
    const { make, plant } = await layout();
    const system = await make("system");
    const real = await plant(system, "git");
    const resolve = executableResolver({ PATH: system }, platform);
    expect(resolve("git", system + "-elsewhere")).toBe(real);
    await rm(real);
    expect(resolve("git", system + "-elsewhere")).toBe(real);
  });

  it("starts nothing when the command cannot be resolved", async () => {
    const run = runGitCommand(1_000, executableResolver({ PATH: "" }, platform));
    const failure = await run("git", ["--version"], tmpdir()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GitCommandError);
    expect(String(failure)).toMatch(/git was not found in PATH/);
  });
});
