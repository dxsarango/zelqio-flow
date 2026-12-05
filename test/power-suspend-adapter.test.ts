import { describe, expect, it } from "vitest";
import { platformSuspendAdapter, spawnSuspendExec, stubSuspendAdapter, suspendAdapterFor, type SuspendExec } from "../server/power-suspend";

// Every adapter here receives a recording executor: nothing in this file starts a process or suspends a computer.
function recorder(fail?: Error) {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const exec: SuspendExec = async (file, args) => {
    calls.push({ file, args });
    if (fail) throw fail;
  };
  return { calls, exec };
}

describe("platform suspend adapter", () => {
  it.each([
    ["win32", /powershell\.exe$/i, "SetSuspendState($false, $false, $false)"],
    ["darwin", /^\/usr\/bin\/pmset$/, "sleepnow"],
    ["linux", /^\/usr\/bin\/systemctl$/, "suspend"],
  ] as const)("asks %s to sleep once, with a fixed absolute program", async (platform, program, marker) => {
    const previous = process.env.SystemRoot;
    process.env.SystemRoot = "C:/Windows";
    try {
      const { calls, exec } = recorder();
      const adapter = platformSuspendAdapter(platform, exec);
      expect(adapter.supported).toBe(true);
      expect(calls).toHaveLength(0); // Creating the adapter does nothing.
      await adapter.suspend();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.file).toMatch(program);
      expect(calls[0]!.args.join(" ")).toContain(marker);
    } finally {
      if (previous === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = previous;
    }
  });

  it("can only sleep: no command hibernates, powers off, restarts or forces", async () => {
    process.env.SystemRoot ??= "C:/Windows";
    const forbidden = /hibernat|shutdown|poweroff|halt|reboot|restart|suspend-then|hybrid-sleep|\s-h\b|\/s\b|\/h\b|SetSuspendState\(\$true|-Force/i;
    for (const platform of ["win32", "darwin", "linux"] as const) {
      const { calls, exec } = recorder();
      await platformSuspendAdapter(platform, exec).suspend();
      const text = [calls[0]!.file, ...calls[0]!.args].join(" ").replace("SetSuspendState(bool hibernate, bool force, bool disableWakeEvent)", "");
      expect(text).not.toMatch(forbidden);
    }
  });

  it("passes the failure of the command to the planner", async () => {
    const { exec } = recorder(new Error("denied"));
    await expect(platformSuspendAdapter("linux", exec).suspend()).rejects.toThrow("denied");
  });

  it("is unsupported where it has no known way to sleep", async () => {
    const adapter = platformSuspendAdapter("freebsd", recorder().exec);
    expect(adapter.supported).toBe(false);
    await expect(adapter.suspend()).rejects.toThrow("unsupported platform");
  });

  it("is the unsupported stub in production unless the daemon opts in", () => {
    expect(suspendAdapterFor({}, "linux").supported).toBe(false);
    expect(suspendAdapterFor({ ZELQIO_ENABLE_SUSPEND: "0" }, "linux").supported).toBe(false);
    expect(suspendAdapterFor({ ZELQIO_ENABLE_SUSPEND: "true" }, "linux").supported).toBe(false);
    expect(suspendAdapterFor({ ZELQIO_ENABLE_SUSPEND: "1" }, "linux").supported).toBe(true);
    expect(stubSuspendAdapter().supported).toBe(false);
  });

  it("fails the real executor without touching the system when the program does not exist", async () => {
    // A path that cannot exist: spawning it errors before anything runs, so this stays an isolated check.
    await expect(spawnSuspendExec("/zelqio-no-such-program/never", ["suspend"])).rejects.toThrow();
  });
});
