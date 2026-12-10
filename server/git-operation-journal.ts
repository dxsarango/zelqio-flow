import { z } from "zod";
import { isFullGitObjectId } from "./git-preflight";
import { reconcileGitOperation, type GitReconciliationSnapshot } from "./git-reconciliation";
import { VersionedStore } from "./store";

const intent = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
  repository: z.string().trim().min(1),
  targetRef: z.string().startsWith("refs/").min(6),
  previousSha: z.string().refine(isFullGitObjectId),
  expectedSha: z.string().refine(isFullGitObjectId),
}).refine(value => value.previousSha.length === value.expectedSha.length && value.previousSha !== value.expectedSha);
const journal = z.strictObject({
  operations: z.array(z.strictObject({
    intent,
    // "aborted": refused before anything was dispatched. It no longer blocks the repository.
    status: z.enum(["pending", "applied", "aborted"]),
    /** When the entry stopped being pending; the age retention uses. */
    resolvedAt: z.number().int().nonnegative().optional(),
  })),
});
type Intent = z.infer<typeof intent>;
type Journal = z.infer<typeof journal>;
type RecordStatus = "recorded" | "already_recorded" | "blocked";

/**
 * Fixture journal for prior intent and confirmed observations. Its lock scope is one process, and a
 * stored intent or observation grants no authority to execute a Git operation or retry it.
 */
export class GitOperationJournal {
  private readonly store: VersionedStore<Journal>;

  constructor(directory: string, private readonly clock: () => number = Date.now) {
    this.store = new VersionedStore({
      dir: directory, name: "git-operation-intents", version: 1, schema: journal,
      defaults: () => ({ operations: [] }),
    });
  }

  recordIntent(input: Intent): Promise<RecordStatus> {
    const parsed = intent.safeParse(input);
    if (!parsed.success) return Promise.resolve("blocked");
    const current = parsed.data;
    return this.store.update<RecordStatus>(({ operations }) => {
      const index = operations.findIndex(entry => entry.intent.id === current.id);
      const existing = operations[index];
      const others = operations.some(entry => entry.status === "pending" && entry.intent.repository === current.repository
        && entry.intent.id !== current.id);
      if (existing) {
        const same = existing.intent.repository === current.repository && existing.intent.targetRef === current.targetRef
          && existing.intent.previousSha === current.previousSha && existing.intent.expectedSha === current.expectedSha;
        if (!same) return { result: "blocked" };
        if (existing.status !== "aborted") return { result: "already_recorded" };
        // Nothing was dispatched for an aborted intent, so the same operation may be tried again.
        if (others) return { result: "blocked" };
        return { result: "recorded", next: { operations: operations.with(index, { intent: existing.intent, status: "pending" }) } };
      }
      if (others) return { result: "blocked" };
      return { result: "recorded", next: { operations: [...operations, { intent: current, status: "pending" }] } };
    });
  }

  reconcile(id: string, snapshot: GitReconciliationSnapshot) {
    type Result = ReturnType<typeof reconcileGitOperation> | { status: "missing_intent" } | { status: "already_applied" };
    return this.store.update<Result>(({ operations }) => {
      const index = operations.findIndex(entry => entry.intent.id === id);
      const current = operations[index];
      if (!current) return { result: { status: "missing_intent" } };
      if (current.status === "applied") return { result: { status: "already_applied" } };
      const result = reconcileGitOperation(current.intent, snapshot);
      if (result.status !== "applied") return { result };
      return {
        result,
        next: { operations: operations.with(index, { ...current, status: "applied", resolvedAt: this.clock() }) },
      };
    });
  }

  /** Records that a pending operation was refused before dispatch, so it stops blocking the repository. */
  abort(id: string): Promise<boolean> {
    return this.store.update<boolean>(({ operations }) => {
      const index = operations.findIndex(entry => entry.intent.id === id);
      const current = operations[index];
      if (!current || current.status !== "pending") return { result: false };
      return { result: true, next: { operations: operations.with(index, { ...current, status: "aborted", resolvedAt: this.clock() }) } };
    });
  }

  /** For display: never creates, repairs or writes the journal. */
  snapshot(): Promise<Journal> {
    return this.store.snapshot();
  }

  /** Strict read for callers that must not repair or guess: throws when the file is unreadable or from a newer version. */
  read(): Promise<Journal> {
    return this.store.update(current => ({ result: current }));
  }

  /**
   * Drops applied or aborted entries resolved at least `maxAgeMs` ago. Entries from before `resolvedAt` existed are
   * stamped now, so they age out later instead of staying forever. Pending entries are never removed.
   */
  forgetResolved(maxAgeMs: number): Promise<number> {
    return this.store.update<number>(({ operations }) => {
      const now = this.clock();
      const stamped = operations.map(entry => entry.status !== "pending" && entry.resolvedAt === undefined ? { ...entry, resolvedAt: now } : entry);
      const kept = stamped.filter(entry => entry.status === "pending" || now - entry.resolvedAt! < maxAgeMs);
      const changed = kept.length !== operations.length || stamped.some((entry, index) => entry !== operations[index]);
      return changed ? { result: operations.length - kept.length, next: { operations: kept } } : { result: 0 };
    });
  }
}
