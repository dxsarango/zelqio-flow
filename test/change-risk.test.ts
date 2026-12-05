import { describe, expect, it } from "vitest";
import { classifyChange, executableFiles, isSensitivePath, type ScannedFiles } from "../server/change-risk";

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

  it("reads executable modes from diff headers only", () => {
    const patch = [
      "diff --git a/run.sh b/run.sh", "new file mode 100755", "index 0000000..1111111",
      "diff --git a/notes.md b/notes.md", "index 2..3 100644", "+new file mode 100755 is only text here",
      "diff --git a/bin/tool b/bin/tool", "old mode 100644", "new mode 100755",
    ].join("\n");
    expect(executableFiles(patch)).toEqual(["run.sh", "bin/tool"]);
  });
});
