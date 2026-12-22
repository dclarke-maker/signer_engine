import { and, eq, inArray, isNull, or } from "drizzle-orm";

import {
  captureSessions,
  dataDeletionRequests,
  feedbackVotes,
  landmarkSequences,
  nmmTags,
  qualitativeRatings,
  splitAssignments,
  translationJobs,
} from "../drizzle/schema";
import { getDb } from "./db";
import { listSignerSequenceKeys, removeLandmarkSequence } from "./sequence-storage";

/**
 * Deletes a signer's research data when they withdraw consent.
 *
 * What goes: every landmark-sequence object under the signer's storage prefix,
 * and every research row derived from their signing - capture sessions,
 * sequence metadata, non-manual marker tags, translation jobs, and the
 * feedback votes, qualitative ratings, and split assignment tied to them.
 *
 * What stays: consent_records (the withdrawal itself is the audit trail), the
 * data_deletion_requests row recording what was deleted and when, and the
 * signer account, which is identity rather than research data and which the
 * consent audit trail points at.
 *
 * Order matters. Objects go first, because once the database rows are gone
 * nothing remembers which keys to delete. Research rows go only after every
 * object is confirmed gone, so a partial failure leaves the request pending
 * with enough on record to finish the job, never a silent gap. The export's
 * consent filter keeps the signer out of datasets in the meantime.
 */

export type SequenceStore = {
  listSignerKeys(signerId: number): Promise<string[]>;
  remove(key: string): Promise<void>;
};

export const objectStorageSequenceStore: SequenceStore = {
  listSignerKeys: listSignerSequenceKeys,
  remove: removeLandmarkSequence,
};

export type DeletionOutcome = {
  requestId: number;
  status: "complete" | "pending";
  objectsDeleted: number;
  objectsRemaining: number;
  rowsDeleted: number;
  error: string | null;
};

const ERROR_MAX = 512;

/**
 * The reason recorded for a failed attempt. Kept to an error's name and
 * message: storage errors can carry request metadata, and none of it belongs
 * in a database column an operator will read.
 */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    const label = typeof code === "string" && code ? code : error.name;
    return `${label}: ${error.message}`.slice(0, 200);
  }
  return String(error).slice(0, 200);
}

/**
 * Removes each key independently, so one refusal does not stop the rest.
 * Reports exactly which keys were confirmed gone and which were not.
 */
export async function removeSequenceObjects(keys: string[], store: SequenceStore) {
  const deleted: string[] = [];
  const failed: { key: string; reason: string }[] = [];
  for (const key of new Set(keys)) {
    try {
      await store.remove(key);
      deleted.push(key);
    } catch (error) {
      failed.push({ key, reason: describeError(error) });
    }
  }
  return { deleted, failed };
}

/** Builds the lastError text for an attempt that left objects behind. */
export function summarizeObjectFailures(input: {
  listingError: string | null;
  failed: { reason: string }[];
  total: number;
}): string | null {
  const parts: string[] = [];
  if (input.listingError) {
    parts.push(`Stored objects could not be listed (${input.listingError}).`);
  }
  if (input.failed.length > 0) {
    parts.push(
      `${input.failed.length} of ${input.total} objects could not be deleted ` +
        `(${input.failed[0].reason}).`,
    );
  }
  return parts.length > 0 ? parts.join(" ").slice(0, ERROR_MAX) : null;
}

async function requireDb() {
  const db = await getDb();
  if (!db) throw new Error("The research database is not configured.");
  return db;
}

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;
type Executor = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

function affected(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  const rows = (header as { affectedRows?: unknown } | undefined)?.affectedRows;
  return typeof rows === "number" ? rows : 0;
}

/**
 * Returns the signer's owed deletion, opening one if none is pending. A signer
 * holds at most one pending request; completed ones stay as history.
 */
export async function openDeletionRequest(executor: Executor, signerId: number) {
  const pending = (
    await executor
      .select({ id: dataDeletionRequests.id })
      .from(dataDeletionRequests)
      .where(
        and(eq(dataDeletionRequests.signerId, signerId), isNull(dataDeletionRequests.completedAt)),
      )
      .limit(1)
  )[0];
  if (pending) return pending.id;

  const inserted = await executor.insert(dataDeletionRequests).values({ signerId });
  const header = (Array.isArray(inserted) ? inserted[0] : inserted) as { insertId?: number };
  if (typeof header?.insertId !== "number") {
    throw new Error("The deletion request could not be recorded.");
  }
  return header.insertId;
}

/** Deletes every research row for one signer, in one transaction. */
async function deleteResearchRows(db: Db, signerId: number): Promise<number> {
  return db.transaction(async (tx) => {
    const sessionIds = (
      await tx
        .select({ id: captureSessions.id })
        .from(captureSessions)
        .where(eq(captureSessions.signerId, signerId))
    ).map((r) => r.id);

    const jobIds =
      sessionIds.length > 0
        ? (
            await tx
              .select({ id: translationJobs.id })
              .from(translationJobs)
              .where(inArray(translationJobs.sessionId, sessionIds))
          ).map((r) => r.id)
        : [];

    let rows = 0;

    // Votes and ratings go if the signer cast them, or if they judge a
    // translation of this signer's signing - including anonymous ones, which
    // would otherwise outlive the job they describe.
    rows += affected(
      await tx
        .delete(feedbackVotes)
        .where(
          jobIds.length > 0
            ? or(eq(feedbackVotes.signerId, signerId), inArray(feedbackVotes.translationJobId, jobIds))
            : eq(feedbackVotes.signerId, signerId),
        ),
    );
    rows += affected(
      await tx
        .delete(qualitativeRatings)
        .where(
          jobIds.length > 0
            ? or(
                eq(qualitativeRatings.signerId, signerId),
                inArray(qualitativeRatings.translationJobId, jobIds),
              )
            : eq(qualitativeRatings.signerId, signerId),
        ),
    );

    if (sessionIds.length > 0) {
      rows += affected(
        await tx.delete(translationJobs).where(inArray(translationJobs.sessionId, sessionIds)),
      );
      rows += affected(await tx.delete(nmmTags).where(inArray(nmmTags.sessionId, sessionIds)));
      rows += affected(
        await tx.delete(landmarkSequences).where(inArray(landmarkSequences.sessionId, sessionIds)),
      );
    }
    rows += affected(
      await tx.delete(captureSessions).where(eq(captureSessions.signerId, signerId)),
    );
    rows += affected(
      await tx.delete(splitAssignments).where(eq(splitAssignments.signerId, signerId)),
    );
    return rows;
  });
}

/** One process never runs the same request twice at once (route and sweep). */
const inFlight = new Map<number, Promise<DeletionOutcome>>();

/**
 * Runs, or re-runs, one deletion request. Safe to call any number of times:
 * removing an absent object and deleting an absent row both succeed. Never
 * throws for a storage or database fault - the request stays pending with the
 * reason recorded, and the caller is told.
 */
export function runDeletion(
  requestId: number,
  store: SequenceStore = objectStorageSequenceStore,
): Promise<DeletionOutcome> {
  const running = inFlight.get(requestId);
  if (running) return running;
  const attempt = attemptDeletion(requestId, store).finally(() => inFlight.delete(requestId));
  inFlight.set(requestId, attempt);
  return attempt;
}

async function attemptDeletion(requestId: number, store: SequenceStore): Promise<DeletionOutcome> {
  const db = await requireDb();
  const request = (
    await db
      .select()
      .from(dataDeletionRequests)
      .where(eq(dataDeletionRequests.id, requestId))
      .limit(1)
  )[0];
  if (!request) throw new Error(`Deletion request ${requestId} does not exist.`);

  const done = (status: DeletionOutcome["status"], extra: Partial<DeletionOutcome> = {}) => ({
    requestId,
    status,
    objectsDeleted: request.objectsDeleted,
    objectsRemaining: request.objectsRemaining,
    rowsDeleted: request.rowsDeleted,
    error: request.lastError,
    ...extra,
  });

  if (request.completedAt) return done("complete");

  const signerId = request.signerId;
  const attemptedAt = new Date();
  let objectsDeleted = request.objectsDeleted;

  try {
    // Keys the database knows about, plus anything under the signer's prefix
    // that it does not - an upload interrupted between the put and the insert.
    const known = (
      await db
        .select({ key: landmarkSequences.storageKey })
        .from(landmarkSequences)
        .innerJoin(captureSessions, eq(captureSessions.id, landmarkSequences.sessionId))
        .where(eq(captureSessions.signerId, signerId))
    ).map((r) => r.key);

    let listed: string[] = [];
    let listingError: string | null = null;
    try {
      listed = await store.listSignerKeys(signerId);
    } catch (error) {
      listingError = describeError(error);
    }

    const keys = [...new Set([...known, ...listed])];
    const { deleted, failed } = await removeSequenceObjects(keys, store);
    objectsDeleted += deleted.length;

    // A confirmed-gone object no longer needs its row to be found again, and
    // dropping the row now stops a retry from counting it twice.
    if (deleted.length > 0) {
      await db.delete(landmarkSequences).where(inArray(landmarkSequences.storageKey, deleted));
    }

    const objectError = summarizeObjectFailures({ listingError, failed, total: keys.length });
    if (objectError) {
      // Research rows stay until storage is clean: they are what lets the
      // retry find the session ids and finish. Exports exclude them meanwhile.
      await db
        .update(dataDeletionRequests)
        .set({
          attempts: request.attempts + 1,
          lastAttemptAt: attemptedAt,
          lastError: objectError,
          objectsDeleted,
          objectsRemaining: failed.length,
        })
        .where(eq(dataDeletionRequests.id, requestId));
      return done("pending", {
        objectsDeleted,
        objectsRemaining: failed.length,
        error: objectError,
      });
    }

    const rowsDeleted = request.rowsDeleted + (await deleteResearchRows(db, signerId));
    await db
      .update(dataDeletionRequests)
      .set({
        attempts: request.attempts + 1,
        lastAttemptAt: attemptedAt,
        completedAt: new Date(),
        lastError: null,
        objectsDeleted,
        objectsRemaining: 0,
        rowsDeleted,
      })
      .where(eq(dataDeletionRequests.id, requestId));
    return done("complete", { objectsDeleted, objectsRemaining: 0, rowsDeleted, error: null });
  } catch (error) {
    const reason = `Deletion stopped: ${describeError(error)}`.slice(0, ERROR_MAX);
    // Best effort: if the database is what failed, this may fail too, and the
    // request is still pending for the sweep either way.
    await db
      .update(dataDeletionRequests)
      .set({
        attempts: request.attempts + 1,
        lastAttemptAt: attemptedAt,
        lastError: reason,
        objectsDeleted,
      })
      .where(eq(dataDeletionRequests.id, requestId))
      .catch(() => undefined);
    return done("pending", { objectsDeleted, error: reason });
  }
}

/** Opens (or reuses) the signer's pending request and runs it. */
export async function requestDeletion(
  signerId: number,
  store: SequenceStore = objectStorageSequenceStore,
) {
  const db = await requireDb();
  return runDeletion(await openDeletionRequest(db, signerId), store);
}

export async function getPendingDeletion(signerId: number) {
  const db = await requireDb();
  const row = (
    await db
      .select()
      .from(dataDeletionRequests)
      .where(
        and(eq(dataDeletionRequests.signerId, signerId), isNull(dataDeletionRequests.completedAt)),
      )
      .limit(1)
  )[0];
  return row ?? null;
}

/** Retries the signer's owed deletion, if any. Null when nothing is owed. */
export async function retrySignerDeletion(
  signerId: number,
  store: SequenceStore = objectStorageSequenceStore,
) {
  const pending = await getPendingDeletion(signerId);
  return pending ? runDeletion(pending.id, store) : null;
}

export async function pendingDeletionSignerIds(): Promise<Set<number>> {
  const db = await requireDb();
  return new Set(
    (
      await db
        .select({ signerId: dataDeletionRequests.signerId })
        .from(dataDeletionRequests)
        .where(isNull(dataDeletionRequests.completedAt))
    ).map((r) => r.signerId),
  );
}

/** Re-runs every owed deletion. Used by the server's sweep and by operators. */
export async function retryPendingDeletions(
  store: SequenceStore = objectStorageSequenceStore,
): Promise<DeletionOutcome[]> {
  const db = await requireDb();
  const pending = await db
    .select({ id: dataDeletionRequests.id })
    .from(dataDeletionRequests)
    .where(isNull(dataDeletionRequests.completedAt));
  const outcomes: DeletionOutcome[] = [];
  for (const { id } of pending) outcomes.push(await runDeletion(id, store));
  return outcomes;
}

export const DELETION_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Comes back to owed deletions on a timer, so a storage outage at the moment
 * of withdrawal delays deletion rather than cancelling it. Every attempt that
 * still falls short is logged with its reason.
 */
export function startDeletionRetrySweep(intervalMs = DELETION_SWEEP_INTERVAL_MS) {
  const sweep = async () => {
    try {
      for (const outcome of await retryPendingDeletions()) {
        if (outcome.status === "pending") {
          console.error(
            `[withdrawal] deletion request ${outcome.requestId} is still pending: ` +
              `${outcome.objectsRemaining} objects remain. ${outcome.error ?? ""}`,
          );
        }
      }
    } catch (error) {
      console.error(`[withdrawal] the deletion sweep could not run: ${describeError(error)}`);
    }
  };
  const first = setTimeout(sweep, 30_000);
  const timer = setInterval(sweep, intervalMs);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
