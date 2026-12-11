import { describe, expect, it } from "vitest";
import { resources } from "../client/resources";
import { agentOutcomeStatusKey, isAgentOutcomeCheck, splitInspectorEvidence } from "../client/run-inspector-view";
import type { EvidencePreviewProjection } from "../shared/evidence-preview";

type Check = EvidencePreviewProjection["evidence"]["local"][number];

const check = (command: string, status: Check["status"], limitations: Check["limitations"] = []): Check => ({
  command, required: true, status, hasStaleEvidence: false, limitations,
});

const evidence = (local: Check[], ci: Check[] = []): EvidencePreviewProjection["evidence"] => ({ local, ci });

describe("run inspector evidence", () => {
  it("shows the agent outcome apart from the local checks it is not", () => {
    const sections = splitInspectorEvidence(evidence([
      check("agent outcome", "PASS", ["partial_coverage"]),
      check("npm test", "PASS"),
    ], [check("pull request checks", "NOT_RUN")]));

    expect(sections.agentOutcome).toMatchObject({ command: "agent outcome" });
    expect(sections.local.map(item => item.command)).toEqual(["npm test"]);
    expect(sections.ci.map(item => item.command)).toEqual(["pull request checks"]);
    expect(isAgentOutcomeCheck(check("agent outcome", "PASS"))).toBe(true);
    expect(isAgentOutcomeCheck(check("npm test", "PASS"))).toBe(false);
  });

  it("never presents a positive agent outcome as a passed check in either language", () => {
    const key = agentOutcomeStatusKey("ok");
    const texts = {
      en: { status: resources.en.runList.outcome.ok, note: resources.en.runInspector.agentOutcomeNote, heading: resources.en.runInspector.agentOutcome },
      es: { status: resources.es.runList.outcome.ok, note: resources.es.runInspector.agentOutcomeNote, heading: resources.es.runInspector.agentOutcome },
    };

    expect(key).toBe("runList.outcome.ok");
    for (const [locale, text] of Object.entries(texts)) {
      expect(text.status, locale).toMatch(locale === "en" ? /not verified/ : /sin verificar/);
      expect(text.status, locale).not.toMatch(/pass|passed|approved|superad|aprobad/i);
      expect(text.note, locale).not.toMatch(/pass|passed|approved|superad|aprobad/i);
      expect(text.heading, locale).not.toMatch(/local checks|comprobaciones locales/i);
    }
  });

  it("keeps the local checks heading distinct from the agent outcome heading in both languages", () => {
    expect(resources.en.runInspector.agentOutcome).not.toBe(resources.en.runInspector.localChecks);
    expect(resources.es.runInspector.agentOutcome).not.toBe(resources.es.runInspector.localChecks);
    expect(resources.en.runInspector.noLocalChecks).not.toBe("");
    expect(resources.es.runInspector.noLocalChecks).not.toBe("");
  });
});
