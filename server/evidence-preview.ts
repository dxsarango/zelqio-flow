import { evidencePreviewInput, type EvidencePreviewInput, type EvidencePreviewProjection, type EvidencePreviewData } from "../shared/evidence-preview";
import type { RunRecord } from "../shared/runs";

type EvidenceItem = EvidencePreviewInput["evidence"][number];
type Check = EvidencePreviewInput["policy"]["checks"][number];

const resultPriority = { PASS: 0, NOT_RUN: 1, BLOCKED: 2, FAIL: 3 } satisfies Record<EvidenceItem["result"], number>;
const healthPriority = { healthy: 0, unknown: 1, unhealthy: 2 };

function checkKey(check: Pick<Check, "kind" | "command">): string {
  return `${check.kind}:${check.command}`;
}

function projectCheck(check: Check, items: EvidenceItem[], candidateSha: string, now: number): EvidencePreviewProjection["evidence"]["local"][number] {
  // A check the plan marks as not applicable to this candidate is neither run nor required, and nothing can make it pass.
  if (!check.applicable) return { command: check.command, required: false, status: "not_applicable", hasStaleEvidence: false, limitations: [] };
  const current = items.filter(item => item.sha === candidateSha && Date.parse(item.date) <= now);
  const hasStaleEvidence = items.some(item => item.sha !== candidateSha);
  const strongest = current.reduce<EvidenceItem | undefined>((strongest, item) =>
    !strongest || resultPriority[item.result] > resultPriority[strongest.result] ? item : strongest,
  undefined);

  return {
    command: check.command,
    required: check.required,
    status: strongest?.result ?? (hasStaleEvidence ? "stale" : "unknown"),
    hasStaleEvidence,
    limitations: [...new Set(current.flatMap(item => item.limitations))].sort(),
  };
}

function projectPreview(input: EvidencePreviewInput, now: number): EvidencePreviewProjection["preview"] {
  let latest: { time: number; health: EvidencePreviewProjection["preview"]["health"] } | undefined;
  for (const observation of input.preview) {
    const time = Date.parse(observation.observedAt);
    if (time > now || (latest && time < latest.time)) continue;

    const health = observation.sha !== input.candidateSha || now - time >= input.policy.previewMaxAgeMs
      ? "stale" : observation.health;
    // The latest observation describes the current preview. Ties must never hide stale or adverse health.
    if (!latest || time > latest.time || health === "stale" ||
        (latest.health !== "stale" && healthPriority[health] > healthPriority[latest.health])) {
      latest = { time, health };
    }
  }

  return latest ? { health: latest.health, observedAt: new Date(latest.time).toISOString() }
    : { health: "unknown", observedAt: null };
}

/** Projects supplied observations only. The result describes readiness under the supplied policy. */
export function projectEvidencePreview(rawInput: unknown, clock: () => number): EvidencePreviewProjection {
  const parsed = evidencePreviewInput.safeParse(rawInput);
  if (!parsed.success) throw new Error("Invalid evidence preview input");

  const input = parsed.data;
  const now = clock();
  if (!Number.isFinite(now)) throw new Error("Invalid evidence preview clock");

  const byCheck = new Map<string, EvidenceItem[]>();
  for (const check of input.policy.checks) {
    const key = checkKey(check);
    if (byCheck.has(key)) throw new Error("Duplicate evidence preview check");
    byCheck.set(key, []);
  }
  for (const item of input.evidence) {
    const entries = byCheck.get(checkKey(item));
    if (!entries) throw new Error("Unregistered evidence preview check");
    entries.push(item);
  }

  const evidence: EvidencePreviewProjection["evidence"] = { local: [], ci: [] };
  for (const check of input.policy.checks) {
    evidence[check.kind].push(projectCheck(check, byCheck.get(checkKey(check)) ?? [], input.candidateSha, now));
  }
  const required = [...evidence.local, ...evidence.ci].filter(check => check.required);
  const preview = projectPreview(input, now);
  return {
    candidateSha: input.candidateSha,
    evidence,
    preview,
    ready: required.length > 0 && required.every(check => check.status === "PASS") &&
      (!input.policy.requireHealthyPreview || preview.health === "healthy"),
  };
}

/** Delivery states in which the pull request's checks are known to have settled in the candidate's favor. */
const CHECKS_PASSED = new Set(["merged", "integrated"]);

/**
 * Projects the evidence the plugin already holds for a run's delivered candidate. Reads the run record only:
 * no GitHub, no commands, no writes. The SHA comes from the run. Returns null when the run has no candidate.
 */
export function projectRunEvidence(run: RunRecord, clock: () => number): Extract<EvidencePreviewData, { available: true }> | null {
  const delivery = run.delivery;
  if (!delivery?.sha) return null;
  const date = new Date(run.updatedAt).toISOString();
  const outcome = run.outcome?.state;
  const evidence: EvidenceItem[] = [
    { kind: "local", command: "agent outcome", sha: delivery.sha, date, limitations: ["partial_coverage"],
      // The agent finishing is not a local check: the plugin holds no local check results, so this never reads as PASS.
      result: outcome === "needs_review" ? "BLOCKED" : "NOT_RUN" },
    { kind: "ci", command: "pull request checks", sha: delivery.sha, date, limitations: [],
      result: CHECKS_PASSED.has(delivery.state) ? "PASS" : delivery.state === "blocked" ? "BLOCKED" : "NOT_RUN" },
  ];
  const projection = projectEvidencePreview({
    candidateSha: delivery.sha,
    evidence,
    preview: [],
    policy: {
      checks: [
        { kind: "local", command: "agent outcome", required: true },
        { kind: "ci", command: "pull request checks", required: true },
      ],
      requireHealthyPreview: false,
      previewMaxAgeMs: 1,
    },
  }, clock);
  return { available: true, deliveryState: delivery.state, ...(delivery.prUrl ? { prUrl: delivery.prUrl } : {}), projection };
}
