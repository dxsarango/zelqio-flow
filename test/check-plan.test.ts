import { describe, expect, it } from "vitest";
import { planChecks, changeScopes, type CheckSpec } from "../server/check-plan";
import { projectEvidencePreview } from "../server/evidence-preview";

const sha = "a".repeat(40);
const specs: CheckSpec[] = [
  { kind: "local", command: "typecheck", scope: "code", required: true },
  { kind: "local", command: "docs links", scope: "docs", required: true },
  { kind: "local", command: "visual review", scope: "ui", required: false },
  { kind: "ci", command: "pull request checks", scope: "any", required: true },
];

describe("proportional check plan", () => {
  it("scopes a candidate by what it changes and never reads an unknown path as documentation", () => {
    expect([...changeScopes(["README.md", "docs/a.txt"])]).toEqual(["docs"]);
    expect([...changeScopes(["client/a.tsx"])].sort()).toEqual(["code", "ui"]);
    expect([...changeScopes(["notes.bin"])]).toEqual(["code"]);
  });

  it("marks the checks a documentation-only candidate does not need as not applicable", () => {
    const plan = planChecks(["docs/guide.md"], specs);
    expect(plan.map(check => [check.command, check.applicable, check.required])).toEqual([
      ["typecheck", false, false], ["docs links", true, true], ["visual review", false, false], ["pull request checks", true, true],
    ]);
  });

  it("keeps every check for code and for an empty change", () => {
    expect(planChecks(["server/a.ts"], specs).filter(check => !check.applicable).map(check => check.command)).toEqual(["docs links", "visual review"]);
    expect(planChecks([], specs).every(check => check.applicable)).toBe(true);
  });

  it("projects not applicable checks without letting them block or satisfy readiness", () => {
    const policy = { checks: planChecks(["docs/guide.md"], specs), requireHealthyPreview: false, previewMaxAgeMs: 1000 };
    const date = "2026-12-05T00:00:00Z";
    const evidence = [
      { kind: "local" as const, command: "docs links", result: "PASS" as const, sha, date, limitations: [] },
      { kind: "ci" as const, command: "pull request checks", result: "PASS" as const, sha, date, limitations: [] },
      // Evidence for a check the plan does not apply stays ignored: it cannot turn into a pass.
      { kind: "local" as const, command: "typecheck", result: "FAIL" as const, sha, date, limitations: [] },
    ];
    const projection = projectEvidencePreview({ candidateSha: sha, evidence, preview: [], policy }, () => Date.parse(date) + 1);
    expect(projection.evidence.local.map(check => [check.command, check.status])).toEqual([
      ["typecheck", "not_applicable"], ["docs links", "PASS"], ["visual review", "not_applicable"],
    ]);
    expect(projection.ready).toBe(true);
  });

  it("is not ready when the only required checks are not applicable", () => {
    const policy = { checks: [{ kind: "local" as const, command: "typecheck", required: true, applicable: false }], requireHealthyPreview: false, previewMaxAgeMs: 1000 };
    expect(projectEvidencePreview({ candidateSha: sha, evidence: [], preview: [], policy }, () => Date.now()).ready).toBe(false);
  });
});
