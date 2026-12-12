import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DUPLICATED_SHELL_COMMANDS, shellDenyEnabled, shellDenyRules } from "../server/opencode-shell-policy";

const all = Object.fromEntries(DUPLICATED_SHELL_COMMANDS.map(command => [command + " *", "deny"]));

describe("experimental OpenCode shell denials", () => {
  it.each([undefined, null, {}, { enabled: true }, { options: {} }, { options: { auto_accept: true } },
    { options: { permission: { edit: "ask" } } }, { options: { permission: { bash: { "git *": "allow" } } } }])(
    "adds only denials when nothing configured can be loosened (%j)", configured => {
      expect(shellDenyRules(configured)).toEqual(all);
    });

  // Each of these would be replaced by the object the creation sends, loosening what the owner configured.
  it.each([{ options: { permission: "deny" } }, { options: { permission: { bash: "deny" } } }, { params: { permission: "ask" } },
    { options: "x" }, "x"])("adds nothing over %j", configured => {
    expect(shellDenyRules(configured)).toBeUndefined();
  });

  it("leaves a pattern the owner already set as it is", () => {
    const rules = shellDenyRules({ options: { permission: { bash: { "rg *": "allow" } } } })!;
    expect(rules).not.toHaveProperty("rg *");
    expect(Object.values(rules)).toEqual(Array(DUPLICATED_SHELL_COMMANDS.length - 1).fill("deny"));
  });

  it("is off unless the operator's file turns it on", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zelqio-exp-"));
    try {
      expect(await shellDenyEnabled(directory)).toBe(false);
      await writeFile(join(directory, "experiments.json"), "{ not json");
      expect(await shellDenyEnabled(directory)).toBe(false);
      await writeFile(join(directory, "experiments.json"), JSON.stringify({ opencodeShellDeny: "yes" }));
      expect(await shellDenyEnabled(directory)).toBe(false);
      await writeFile(join(directory, "experiments.json"), JSON.stringify({ opencodeShellDeny: true }));
      expect(await shellDenyEnabled(directory)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
