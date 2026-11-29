#!/usr/bin/env node
// Lists the published Paseo versions the compatibility matrix does not cover yet (docs/COMPATIBILITY.md).
// Usage: node tools/check-paseo-compat.mjs [--offline <versions.json>]
// It only reads: the npm registry metadata of @getpaseo/plugin. Exit code 1 means there is work to do.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const read = path => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const parts = version => version.split("-")[0].split(".").map(Number);
const compare = (a, b) => { const [x, y] = [parts(a), parts(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

const verified = new Set(read("docs/paseo-compatibility.json").verified.map(entry => entry.version));
const declared = /^>=(\d+\.\d+\.\d+) <(\d+\.\d+\.\d+)$/.exec(read("paseo-plugin.json").requirements.paseo);
if (!declared) throw new Error("The manifest range must look like \">=A.B.C <D.E.F\".");
const [, from, before] = declared;

const offline = process.argv[2] === "--offline" ? JSON.parse(readFileSync(process.argv[3], "utf8")) : null;
const published = (offline ?? JSON.parse(execFileSync("npm", ["view", "@getpaseo/plugin", "versions", "--json"], { encoding: "utf8", shell: process.platform === "win32" })))
  .filter(version => /^\d+\.\d+\.\d+$/.test(version));

const inside = published.filter(version => compare(version, from) >= 0 && compare(version, before) < 0);
const patchesWithoutEvidence = inside.filter(version => !verified.has(version));
const outsideNewer = published.filter(version => compare(version, before) >= 0).sort(compare);

console.log(`Declared range: >=${from} <${before}`);
console.log(`Verified: ${[...verified].sort(compare).join(", ")}`);
if (patchesWithoutEvidence.length) console.log(`Inside the range without evidence (verify soon, same procedure): ${patchesWithoutEvidence.join(", ")}`);
if (outsideNewer.length) console.log(`Newer than the range (not claimed; run the procedure before widening it): ${outsideNewer.join(", ")}`);
if (!patchesWithoutEvidence.length && !outsideNewer.length) console.log("Every published version is covered.");
process.exitCode = patchesWithoutEvidence.length || outsideNewer.length ? 1 : 0;
