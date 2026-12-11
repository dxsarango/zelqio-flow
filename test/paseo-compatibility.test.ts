import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
const parts = (version: string) => version.split(".").map(Number) as [number, number, number];
const compare = (a: string, b: string) => {
  const [x, y] = [parts(a), parts(b)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

/** Parses the only range shape the manifest may use: ">=A.B.C <D.E.F". */
function range(text: string) {
  const match = /^>=(\d+\.\d+\.\d+) <(\d+\.\d+\.\d+)$/.exec(text);
  if (!match) throw new Error(`Unsupported range: ${text}`);
  return { from: match[1], before: match[2] };
}

describe("the Paseo range the manifest declares is backed by evidence (docs/COMPATIBILITY.md)", () => {
  const matrix: Array<{ version: string; date: string; evidence: string }> = read("docs/paseo-compatibility.json").verified;
  const declared = range(read("paseo-plugin.json").requirements.paseo);
  const versions = matrix.map(entry => entry.version).sort(compare);
  const lowest = versions[0];
  const highest = versions.at(-1)!;

  it("lists each verified version once, with a date and its evidence", () => {
    expect(new Set(versions).size).toBe(versions.length);
    for (const entry of matrix) {
      expect(entry.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(entry.evidence.length).toBeGreaterThan(10);
    }
  });

  it("starts at the oldest verified version, never below it", () => {
    expect(declared.from).toBe(lowest);
  });

  it("ends at the next minor after the newest verified one: patches of a verified minor are covered, an unverified minor is not", () => {
    const [major, minor] = parts(highest);
    expect(declared.before).toBe(`${major}.${minor + 1}.0`);
  });

  it("leaves no verified minor series without a verified version inside the range", () => {
    const minors = new Set(versions.map(version => version.split(".").slice(0, 2).join(".")));
    const expected = new Set<string>();
    const [, lowMinor] = parts(lowest);
    const [, highMinor] = parts(highest);
    for (let minor = lowMinor; minor <= highMinor; minor++) expected.add(`0.${minor}`);
    expect([...expected].filter(series => !minors.has(series))).toEqual([]);
  });

  it("keeps the feature inventory evaluated for the newest verified minor series", () => {
    const evaluated = /^Última versión de Paseo evaluada: (\d+\.\d+\.\d+)\r?$/m.exec(readFileSync(join(root, "docs/PASEO-INVENTORY.md"), "utf8"));
    expect(evaluated).not.toBeNull();
    expect(parts(evaluated![1]).slice(0, 2)).toEqual(parts(highest).slice(0, 2));
  });

  it("keeps the e2e fixture plugin inside the declared range, so the harness can run on every verified version", () => {
    const fixture = range(read("poc/e2e/fixture/paseo-plugin.json").requirements.paseo);
    expect(compare(fixture.before, declared.before)).toBe(0);
  });
});
