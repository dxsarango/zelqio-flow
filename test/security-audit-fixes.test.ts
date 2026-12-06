import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { GitDelivery } from "../server/git-delivery";
import { RunManager } from "../server/run-manager";
import { createMockServer } from "./mock-sdk";
import { redactSecrets } from "../server/quota-signal";
import { runSubmitInput } from "../shared/runs";

describe("working directory of a submitted run", () => {
  const accepts = (cwd: string) => runSubmitInput.safeParse({ prompt: "Do it", cwd }).success;

  it("accepts absolute local paths", () => {
    expect(accepts("C:\\dev\\project")).toBe(true);
    expect(accepts("c:/dev/project")).toBe(true);
    expect(accepts("/home/person/project")).toBe(true);
  });

  it("refuses relative paths, network shares and device paths", () => {
    expect(accepts("project")).toBe(false);
    expect(accepts("..\\project")).toBe(false);
    expect(accepts("\\\\host\\share\\project")).toBe(false);
    expect(accepts("//host/share/project")).toBe(false);
    expect(accepts("\\\\?\\C:\\project")).toBe(false);
    expect(accepts("C:project")).toBe(false);
    expect(accepts("/work/\0repo")).toBe(false);
  });
});

describe("redaction of credentials before text is stored, published or handed to another provider", () => {
  const hidden = (text: string, secret: string) => {
    const out = redactSecrets(text);
    expect(out).not.toContain(secret);
    return out;
  };

  it("covers names with a prefix and JSON-quoted keys", () => {
    hidden("OPENAI_API_KEY=abcd1234efgh5678", "abcd1234efgh5678");
    hidden("DB_PASSWORD: hunter2hunter2", "hunter2hunter2");
    hidden("AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENGbPxRfiCY", "wJalrXUtnFEMI");
    hidden('{"password": "correct-horse-battery"}', "correct-horse-battery");
    hidden("'token': 'abcdef1234567890'", "abcdef1234567890");
  });

  it("covers common token formats and credentials inside URLs", () => {
    hidden("slack xoxb-1234567890-abcdefghij", "xoxb-1234567890-abcdefghij");
    hidden("key AIzaSyA1234567890abcdefghijklmnopqrstuv", "AIzaSyA1234567890abcdefghijklmnopqrstuv");
    hidden("npm_abcdefghijklmnopqrstuvwxyz0123456789", "npm_abcdefghijklmnopqrstuvwxyz0123456789");
    hidden("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop", "eyJhbGciOiJIUzI1NiJ9");
    hidden("temporary ASIAABCDEFGHIJKLMNOP", "ASIAABCDEFGHIJKLMNOP");
    expect(hidden("clone https://user:s3cretpass@example.com/repo.git", "s3cretpass")).toContain("example.com/repo.git");
  });

  it("leaves ordinary text alone", () => {
    const text = "Update the token counter and the password field label in the form.";
    expect(redactSecrets(text)).toBe(text);
  });
});

describe("dependency residue cleanup never follows a link", () => {
  it.each([["cwd"], ["node_modules"]])("keeps the target of a linked %s", async which => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "zelqio-residue-")));
    try {
      const other = join(base, "other");
      await mkdir(join(other, "node_modules"), { recursive: true });
      await writeFile(join(other, "node_modules", "sentinel.txt"), "keep");
      const type = process.platform === "win32" ? "junction" : "dir";
      const cwd = join(base, "retired");
      if (which === "cwd") await symlink(other, cwd, type);
      else {
        await mkdir(cwd);
        await symlink(join(other, "node_modules"), join(cwd, "node_modules"), type);
      }
      await (new GitDelivery(base) as unknown as { dropDependencyResidue(cwd: string): Promise<void> }).dropDependencyResidue(cwd);
      expect(await readFile(join(other, "node_modules", "sentinel.txt"), "utf8")).toBe("keep");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("still removes a real node_modules in a directory that is no longer a checkout", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "zelqio-residue-")));
    try {
      await mkdir(join(base, "node_modules"));
      await writeFile(join(base, "node_modules", "a.txt"), "x");
      await (new GitDelivery(base) as unknown as { dropDependencyResidue(cwd: string): Promise<void> }).dropDependencyResidue(base);
      expect(await readdir(base)).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("native agents created with a parent are not adopted as root runs", () => {
  it("skips an Automatic agent that has a parent but adopts one without", async () => {
    const home = await mkdtemp(join(tmpdir(), "zelqio-home-"));
    const previous = process.env.ZELQIO_FLOW_HOME;
    process.env.ZELQIO_FLOW_HOME = home;
    const adopt = vi.spyOn(RunManager.prototype, "adopt").mockResolvedValue({} as never);
    try {
      const mock = createMockServer();
      const dispose = contribute(mock.server);
      const hook = mock.hooks.get("agent.create.after")!;
      // The adopted provider and model are the ones Paseo reports for the agent now.
      let effective: Record<string, unknown> = { provider: "alpha", model: "alpha-model", status: "running" };
      const paseo = {
        workspaces: { list: async () => ({ entries: [] }) },
        agents: { ref: () => ({ refresh: async () => ({ agent: effective }), setMetadata: async () => undefined }) },
      } as never;
      const agent = { id: "a1", provider: "alpha", cwd: home, metadata: { "zelqio-flow.orchestration": { version: 1, mode: "automatic" } }, parentAgentId: null };
      await hook({ agent: { ...agent, parentAgentId: "agent-parent" } }, { paseo });
      expect(adopt).not.toHaveBeenCalled();
      effective = { status: "running" };
      await hook({ agent }, { paseo });
      expect(adopt).not.toHaveBeenCalled();
      effective = { provider: "alpha", model: "alpha-model", status: "running" };
      await hook({ agent }, { paseo });
      expect(adopt).toHaveBeenCalledTimes(1);
      expect(adopt).toHaveBeenCalledWith(expect.objectContaining({ agentId: "a1", provider: "alpha", model: "alpha-model" }));
      dispose();
    } finally {
      adopt.mockRestore();
      if (previous === undefined) delete process.env.ZELQIO_FLOW_HOME; else process.env.ZELQIO_FLOW_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });
});
