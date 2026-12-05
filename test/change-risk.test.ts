import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyChange, isSensitivePath, parseRawDiff, type ScannedFiles } from "../server/change-risk";

const files = (list: string[], executable: string[] = []): ScannedFiles => Object.assign([...list], { executable });

describe("change risk", () => {
  it("keeps the previous verdicts", () => {
    expect(classifyChange(files(["README.md", "docs/a.md", "test/a.test.ts"]), "smart_review")).toBe("low");
    expect(classifyChange(files(["client/a.tsx"]), "smart_review")).toBe("reversible_experience");
    expect(classifyChange(files(["server/a.ts"]), "smart_review")).toBe("unknown");
    expect(classifyChange(files(["server/a.ts"]), "autopilot")).toBe("unknown");
    expect(classifyChange(files(["server/a.ts"]), "auto_merge")).toBe("low");
    expect(classifyChange(files(["server/a.ts"]), "review_first")).toBe("low");
    expect(classifyChange(files(["package.json"]), "auto_merge")).toBe("sensitive");
    expect(classifyChange(files(["server/auth.ts"]), "auto_merge")).toBe("sensitive");
    expect(classifyChange(files(["docs/setup/a.md"]), "smart_review")).toBe("unknown");
  });

  it.each([
    "packages/web/package.json", "apps/api/yarn.lock", "service/Dockerfile", "ci/build.sh", "tools/run.ps1", "app/.env.local",
    "sub/.github/workflows/x.yml", "backend/go.mod", "backend/requirements-dev.txt", "pkg/.husky/pre-commit", "x/.gitmodules",
  ])("treats %s as sensitive at any depth, in every mode", path => {
    expect(isSensitivePath(path)).toBe(true);
    for (const mode of ["smart_review", "autopilot", "auto_merge", "review_first"]) expect(classifyChange(files([path]), mode)).toBe("sensitive");
  });

  it("treats a file that becomes executable as sensitive whatever its name", () => {
    expect(classifyChange(files(["docs/guide.md"], ["docs/guide.md"]), "auto_merge")).toBe("sensitive");
    expect(classifyChange(files(["docs/guide.md"]), "auto_merge")).toBe("low");
  });

  it("is sensitive when one file of a mixed change is", () => {
    expect(classifyChange(files(["client/a.css", "lib/package.json"]), "smart_review")).toBe("sensitive");
  });

  it("reads changed paths and new executable modes exactly, however the path is spelled", () => {
    const raw = (...entries: Array<[string, string, string]>) => entries.map(([from, to, path]) => `:${from} ${to} 1111111 2222222 M\u0000${path}\u0000`).join("");
    const parsed = parseRawDiff(raw(
      ["000000", "100755", "run.sh"], ["100644", "100644", "notes.md"], ["100644", "100755", "bin/tool"], ["100755", "100755", "kept.sh"],
      ["000000", "100755", "dir with space/ünï cödé.sh"], ["000000", "100755", "quote\"d\back.sh"], ["000000", "100755", "tab	name.sh"], ["000000", "100755", "日本語/実行.sh"],
    ));
    expect([...parsed]).toEqual(["run.sh", "notes.md", "bin/tool", "kept.sh", "dir with space/ünï cödé.sh", "quote\"d\back.sh", "tab	name.sh", "日本語/実行.sh"]);
    expect(parsed.executable).toEqual(["run.sh", "bin/tool", "dir with space/ünï cödé.sh", "quote\"d\back.sh", "tab	name.sh", "日本語/実行.sh"]);
    // Every executable path is in the file list, so the mode check always lines up with the files it classifies.
    expect(parsed.executable!.every(path => parsed.includes(path))).toBe(true);
    expect(classifyChange(parsed, "auto_merge")).toBe("sensitive");
  });

  it("ignores text that only looks like a header and an empty diff", () => {
    expect([...parseRawDiff("")]).toEqual([]);
    expect(parseRawDiff("+new file mode 100755\u0000diff --git a/x b/x\u0000").executable).toEqual([]);
  });

  it("matches what Git reports for non-ASCII and spaced paths, which `diff --name-only` without -z would quote", () => {
    const cwd = mkdtempSync(join(tmpdir(), "risk-"));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.quotePath=true", ...args], { cwd, encoding: "utf8" });
      git("init", "-q");
      writeFileSync(join(cwd, "seed.txt"), "seed\n");
      git("add", "."); git("commit", "-q", "-m", "seed");
      const base = git("rev-parse", "HEAD").trim();
      mkdirSync(join(cwd, "dir with space"));
      for (const name of ["dir with space/ünï cödé.sh", "実行.sh", "plain.txt"]) writeFileSync(join(cwd, name), "x\n");
      git("add", "."); git("update-index", "--chmod=+x", "--", "dir with space/ünï cödé.sh", "実行.sh");
      git("commit", "-q", "-m", "change");
      const parsed = parseRawDiff(git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--raw", "-z", base, "HEAD", "--"));
      expect([...parsed].sort()).toEqual(["dir with space/ünï cödé.sh", "plain.txt", "実行.sh"]);
      expect([...parsed.executable!].sort()).toEqual(["dir with space/ünï cödé.sh", "実行.sh"]);
      expect(classifyChange(parsed, "auto_merge")).toBe("sensitive");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
