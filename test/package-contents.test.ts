import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

// What would be published: only the plugin code and its manifest, with no private data. `npm pack --dry-run` lists the files
// without writing a tarball.
// npm is run through node, so no shell is involved on any platform: the CLI script sits next to the node binary on Windows.
const npmCli = (): string[] => {
  const fromEnv = process.env.npm_execpath;
  if (fromEnv && /npm-cli\.[cm]?js$/.test(fromEnv)) return [process.execPath, fromEnv];
  const bundled = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  return existsSync(bundled) ? [process.execPath, bundled] : ["npm"];
};
const listing = (): string[] => {
  const [command, ...prefix] = npmCli();
  const output = execFileSync(command, [...prefix, "pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8" });
  const json = output.slice(output.indexOf("["));
  return (JSON.parse(json)[0].files as Array<{ path: string }>).map(file => file.path);
};

const allowedRoot = new Set(["LICENSE", "OVERVIEW.md", "README.md", "README.es.md", "index.client.tsx", "index.server.ts", "package.json", "paseo-plugin.json"]);
const secretFile = /(?:^|\/)(?:\.env[^/]*|[^/]*\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519)|credentials[^/]*|[^/]*\.(?:sqlite|db|log)|runs\.json[^/]*|attempts\.json[^/]*)$/i;
const secretText = /(?:gh[pousr]_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
const personalPath = /(?:[A-Za-z]:\\Users\\[^\\\s"']+|\/Users\/[^/\s"']+\/|\/home\/[^/\s"']+\/)/;

describe("published package", () => {
  const files = listing();

  it("contains only the plugin code, its manifest and the licence", () => {
    const stray = files.filter(path => !allowedRoot.has(path) && !/^(?:client|server|shared)\/[^/].*\.(?:ts|tsx)$/.test(path));
    expect(stray).toEqual([]);
    for (const required of ["paseo-plugin.json", "index.server.ts", "index.client.tsx", "LICENSE"]) expect(files).toContain(required);
  });

  it("carries no tests, planning, evidence, proofs of concept or local state", () => {
    expect(files.filter(path => /^(?:test|planning|docs|poc|tools|\.github|\.claude|\.agents|node_modules)\//.test(path))).toEqual([]);
    expect(files.filter(path => secretFile.test(path))).toEqual([]);
  });

  it("holds no credential-like text and no personal absolute path", () => {
    const hits: string[] = [];
    for (const path of files) {
      const text = readFileSync(path, "utf8");
      if (secretText.test(text)) hits.push(`${path}: credential-like text`);
      if (personalPath.test(text)) hits.push(`${path}: personal path`);
    }
    expect(hits).toEqual([]);
  });

  it("declares a manifest the host can read", () => {
    const manifest = JSON.parse(readFileSync("paseo-plugin.json", "utf8"));
    expect(manifest).toMatchObject({ id: "zelqio-flow", requirements: { paseo: expect.stringMatching(/^>=\d+\.\d+\.\d+/) } });
  });
});
