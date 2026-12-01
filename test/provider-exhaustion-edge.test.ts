import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_EXHAUSTION_MS, ProviderExhaustion, UNKNOWN_RESET_MS } from "../server/provider-exhaustion";
import { ZelqioError } from "../shared/errors";

const HOUR = 3_600_000;
const START = 1_700_000_000_000;

let dir: string;
let now: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "zelqio-exhaustion-"));
  now = START;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const make = () => new ProviderExhaustion(dir, () => now);

interface StoredRecord {
  providerId: string;
  observedAt: number;
  resetsAt?: number;
}

async function stored(): Promise<StoredRecord[]> {
  const text = await readFile(join(dir, "provider-exhaustion.json"), "utf8");
  return (JSON.parse(text) as { data: { records: StoredRecord[] } }).data.records;
}

describe("ProviderExhaustion edge cases", () => {
  it("ignores a reset time in the past and falls back to the six hour default", async () => {
    const exhaustion = make();
    await exhaustion.remember("alpha", now - 5_000);

    const [record] = await stored();
    expect(record).toMatchObject({ providerId: "alpha", observedAt: now });
    expect(record).not.toHaveProperty("resetsAt");

    now = START + UNKNOWN_RESET_MS - 1;
    expect(await exhaustion.active()).toEqual({ alpha: START });

    now = START + UNKNOWN_RESET_MS + 1;
    expect(await exhaustion.active()).toEqual({});
  });

  it("caps a reset hint beyond thirty days", async () => {
    const exhaustion = make();
    await exhaustion.remember("alpha", now + MAX_EXHAUSTION_MS * 2);

    const [record] = await stored();
    expect(record.resetsAt).toBe(now + MAX_EXHAUSTION_MS);

    now = START + MAX_EXHAUSTION_MS - 1;
    expect(await exhaustion.active()).toEqual({ alpha: START });
    now = START + MAX_EXHAUSTION_MS + 1;
    expect(await exhaustion.active()).toEqual({});
  });

  it("keeps a single record with the latest times when the same provider is remembered twice", async () => {
    const exhaustion = make();
    await exhaustion.remember("alpha", now + HOUR);
    const first = now;
    now += 10 * 60_000;
    await exhaustion.remember("alpha", now + 2 * HOUR);

    const records = await stored();
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual({ providerId: "alpha", observedAt: now, resetsAt: now + 2 * HOUR });
    expect(records[0].observedAt).not.toBe(first);

    const active = await exhaustion.active();
    expect(active).toEqual({ alpha: now });
  });

  it("prunes expired records from the file when active() runs", async () => {
    const exhaustion = make();
    await exhaustion.remember("alpha");
    await exhaustion.remember("beta");
    expect(await stored()).toHaveLength(2);

    now = START + UNKNOWN_RESET_MS + 1;
    expect(await exhaustion.active()).toEqual({});
    expect(await stored()).toEqual([]);
  });

  it("changes nothing when clearing a provider that is not remembered", async () => {
    const exhaustion = make();
    await exhaustion.remember("alpha");
    const before = await readFile(join(dir, "provider-exhaustion.json"), "utf8");

    await exhaustion.clear(["unknown"]);

    expect(await readFile(join(dir, "provider-exhaustion.json"), "utf8")).toBe(before);
    expect(await stored()).toHaveLength(1);
  });

  it("does not create a file when clearing an unknown provider from an empty directory", async () => {
    const exhaustion = make();
    await exhaustion.clear(["unknown"]);

    await expect(readFile(join(dir, "provider-exhaustion.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not corrupt the file past the 200 record schema bound", async () => {
    const exhaustion = make();
    for (let index = 0; index < 200; index += 1) {
      await exhaustion.remember(`provider-${index}`);
    }
    expect(await stored()).toHaveLength(200);

    await expect(exhaustion.remember("provider-200")).rejects.toBeInstanceOf(ZelqioError);

    const records = await stored();
    expect(records).toHaveLength(200);
    expect(new Set(records.map(record => record.providerId)).size).toBe(200);
    expect(await exhaustion.active()).toHaveProperty("provider-0");
    expect(await exhaustion.active()).not.toHaveProperty("provider-200");
  }, 120_000);

  it("lets two instances over the same directory see each other's records", async () => {
    const first = make();
    const second = make();

    await first.remember("alpha", now + 2 * HOUR);
    expect(await second.active()).toEqual({ alpha: now });

    now += HOUR;
    await second.remember("beta");
    expect(await first.active()).toEqual({ alpha: now - HOUR, beta: now });
  });
});
