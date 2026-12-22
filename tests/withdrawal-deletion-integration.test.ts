import { beforeEach, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";

import {
  captureSessions,
  consentRecords,
  dataDeletionRequests,
  feedbackVotes,
  landmarkSequences,
  nmmTags,
  qualitativeRatings,
  splitAssignments,
  translationJobs,
} from "../drizzle/schema";
import {
  DeletionPendingError,
  getCurrentConsent,
  grantConsent,
  isConsentCurrent,
  withdrawConsent,
} from "../server/consent-service";
import {
  getPendingDeletion,
  retryPendingDeletions,
  retrySignerDeletion,
  type SequenceStore,
} from "../server/data-deletion-service";
import { getDb } from "../server/db";
import { collectExportRows } from "../server/export-service";
import { recordFeedbackVote, recordQualitativeRating } from "../server/feedback-service";
import { sequenceObjectKey, signerSequencePrefix } from "../server/sequence-storage";
import { seedSentencePrompts, startCaptureSession, storeSequenceForSession } from "../server/session-service";
import { assignSplits, persistSplitAssignments } from "../server/split-service";
import type { LandmarkSequencePayload } from "../shared/landmarks";

const WITHDRAWING = 8101;
const STAYING = 8102;
const SIGNERS = [WITHDRAWING, STAYING];

/** An in-memory bucket that can be told to refuse some deletes, or its listing. */
class FakeBucket implements SequenceStore {
  objects = new Set<string>();
  refuse = new Set<string>();
  listingFails = false;

  async listSignerKeys(signerId: number) {
    if (this.listingFails) throw Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });
    return [...this.objects].filter((k) => k.startsWith(signerSequencePrefix(signerId)));
  }

  async remove(key: string) {
    if (this.refuse.has(key)) throw Object.assign(new Error("Service unavailable"), { code: "SlowDown" });
    this.objects.delete(key);
  }

  keysFor(signerId: number) {
    return [...this.objects].filter((k) => k.startsWith(signerSequencePrefix(signerId)));
  }
}

function payload(sessionId: string, promptId: string): LandmarkSequencePayload {
  return {
    schemaVersion: 1,
    sessionId,
    promptId,
    category: "interrogative",
    extractorId: "fixture@1",
    targetFps: 30,
    achievedFps: 30,
    frameCount: 60,
    durationMs: 2000,
    frames: [],
  };
}

async function db() {
  return (await getDb())!;
}

async function clean() {
  const d = await db();
  const sessions = (
    await d.select({ id: captureSessions.id }).from(captureSessions).where(inArray(captureSessions.signerId, SIGNERS))
  ).map((r) => r.id);
  if (sessions.length > 0) {
    const jobs = (
      await d.select({ id: translationJobs.id }).from(translationJobs).where(inArray(translationJobs.sessionId, sessions))
    ).map((r) => r.id);
    if (jobs.length > 0) {
      await d.delete(feedbackVotes).where(inArray(feedbackVotes.translationJobId, jobs));
      await d.delete(qualitativeRatings).where(inArray(qualitativeRatings.translationJobId, jobs));
    }
    await d.delete(translationJobs).where(inArray(translationJobs.sessionId, sessions));
    await d.delete(nmmTags).where(inArray(nmmTags.sessionId, sessions));
    await d.delete(landmarkSequences).where(inArray(landmarkSequences.sessionId, sessions));
  }
  await d.delete(feedbackVotes).where(inArray(feedbackVotes.signerId, SIGNERS));
  await d.delete(qualitativeRatings).where(inArray(qualitativeRatings.signerId, SIGNERS));
  await d.delete(captureSessions).where(inArray(captureSessions.signerId, SIGNERS));
  await d.delete(splitAssignments).where(inArray(splitAssignments.signerId, SIGNERS));
  await d.delete(consentRecords).where(inArray(consentRecords.signerId, SIGNERS));
  await d.delete(dataDeletionRequests).where(inArray(dataDeletionRequests.signerId, SIGNERS));
}

/** Two stored sentences, one tagged and translated, with votes and ratings on it. */
async function contribute(signerId: number, bucket: FakeBucket) {
  const d = await db();
  await grantConsent({ signerId, consentVersion: "v1", scopes: ["participation"] }, bucket);
  const sessionIds: string[] = [];
  for (const promptId of ["B-02", "A-01"]) {
    const session = await startCaptureSession({ signerId, promptId });
    const key = sequenceObjectKey({ signerId, sessionId: session.id });
    bucket.objects.add(key);
    await storeSequenceForSession({
      sessionId: session.id,
      payload: payload(session.id, promptId),
      storageKey: key,
      sizeBytes: 4096,
      detections: [
        { type: "eyebrow_raise", startFrame: 10, endFrame: 40, confidence: 0.8, ruleVersion: "baseline-v1" },
      ],
    });
    sessionIds.push(session.id);
  }
  const jobId = crypto.randomUUID();
  await d.insert(translationJobs).values({
    id: jobId,
    sessionId: sessionIds[0],
    status: "complete",
    englishResponse: "Where is the hospital?",
    modelVersion: "fixture",
  });
  await recordFeedbackVote({ translationJobId: jobId, signerId, vote: "accurate" });
  // Anonymous judgements of this signer's translation go with it too.
  await recordFeedbackVote({ translationJobId: jobId, signerId: null, vote: "needs_correction" });
  await recordQualitativeRating({ translationJobId: jobId, signerId, naturalness: 4, grammaticality: 4, usefulness: 5 });
  await recordQualitativeRating({ translationJobId: jobId, signerId: null, naturalness: 2, grammaticality: 3, usefulness: 3 });
  return { sessionIds, jobId };
}

async function researchRowCounts(signerId: number, sessionIds: string[], jobId: string) {
  const d = await db();
  const count = async (p: Promise<unknown[]>) => (await p).length;
  return {
    sessions: await count(d.select().from(captureSessions).where(eq(captureSessions.signerId, signerId))),
    sequences: await count(d.select().from(landmarkSequences).where(inArray(landmarkSequences.sessionId, sessionIds))),
    tags: await count(d.select().from(nmmTags).where(inArray(nmmTags.sessionId, sessionIds))),
    jobs: await count(d.select().from(translationJobs).where(inArray(translationJobs.sessionId, sessionIds))),
    votes: await count(d.select().from(feedbackVotes).where(eq(feedbackVotes.translationJobId, jobId))),
    ratings: await count(d.select().from(qualitativeRatings).where(eq(qualitativeRatings.translationJobId, jobId))),
    split: await count(d.select().from(splitAssignments).where(eq(splitAssignments.signerId, signerId))),
  };
}

const NONE = { sessions: 0, sequences: 0, tags: 0, jobs: 0, votes: 0, ratings: 0, split: 0 };
const FULL = { sessions: 2, sequences: 2, tags: 2, jobs: 1, votes: 2, ratings: 2, split: 1 };

/**
 * Exercises withdrawal against a real database, with an in-memory bucket so
 * storage failures can be staged. Skipped unless DATABASE_URL points at a
 * migrated database:
 *   DATABASE_URL=mysql://... pnpm vitest run tests/withdrawal-deletion-integration.test.ts
 */
describe.skipIf(!process.env.DATABASE_URL)("withdrawal deletes research data", () => {
  let bucket: FakeBucket;
  let mine: Awaited<ReturnType<typeof contribute>>;
  let theirs: Awaited<ReturnType<typeof contribute>>;

  beforeEach(async () => {
    await clean();
    await seedSentencePrompts();
    bucket = new FakeBucket();
    mine = await contribute(WITHDRAWING, bucket);
    theirs = await contribute(STAYING, bucket);
    await persistSplitAssignments(assignSplits(SIGNERS, "withdrawal-test-seed"));
    // An upload interrupted after the put and before the insert: the object
    // exists with no row pointing at it, and must still go.
    bucket.objects.add(sequenceObjectKey({ signerId: WITHDRAWING, sessionId: "orphan" }));
  });

  it("deletes the signer's objects and research rows, and nobody else's", async () => {
    expect(await researchRowCounts(WITHDRAWING, mine.sessionIds, mine.jobId)).toEqual(FULL);

    const result = await withdrawConsent(WITHDRAWING, bucket);

    expect(result.granted).toBe(false);
    expect(result.deletion.status).toBe("complete");
    expect(result.deletion.objectsDeleted).toBe(3);
    expect(result.deletion.objectsRemaining).toBe(0);
    expect(bucket.keysFor(WITHDRAWING)).toEqual([]);
    expect(await researchRowCounts(WITHDRAWING, mine.sessionIds, mine.jobId)).toEqual(NONE);

    expect(bucket.keysFor(STAYING)).toHaveLength(2);
    expect(await researchRowCounts(STAYING, theirs.sessionIds, theirs.jobId)).toEqual(FULL);
    expect(isConsentCurrent(await getCurrentConsent(STAYING))).toBe(true);
  });

  it("keeps the consent records and the withdrawal time as the audit trail", async () => {
    const before = Date.now();
    await withdrawConsent(WITHDRAWING, bucket);
    const d = await db();

    const consent = await d.select().from(consentRecords).where(eq(consentRecords.signerId, WITHDRAWING));
    expect(consent).toHaveLength(1);
    expect(consent[0].consentVersion).toBe("v1");
    expect(consent[0].withdrawnAt).not.toBeNull();
    // MariaDB timestamps carry whole seconds.
    expect(consent[0].withdrawnAt!.getTime()).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000);

    const requests = await d.select().from(dataDeletionRequests).where(eq(dataDeletionRequests.signerId, WITHDRAWING));
    expect(requests).toHaveLength(1);
    expect(requests[0].completedAt).not.toBeNull();
    expect(requests[0].attempts).toBe(1);
    expect(requests[0].objectsDeleted).toBe(3);
    expect(requests[0].rowsDeleted).toBeGreaterThan(0);
    expect(requests[0].lastError).toBeNull();
  });

  it("records the withdrawal when storage refuses, then finishes on retry", async () => {
    const stuck = sequenceObjectKey({ signerId: WITHDRAWING, sessionId: mine.sessionIds[1] });
    bucket.refuse.add(stuck);

    const result = await withdrawConsent(WITHDRAWING, bucket);

    // The withdrawal stands even though deletion did not finish.
    expect(isConsentCurrent(await getCurrentConsent(WITHDRAWING))).toBe(false);
    expect(result.deletion.status).toBe("pending");
    expect(result.deletion.objectsDeleted).toBe(2);
    expect(result.deletion.objectsRemaining).toBe(1);
    expect(result.deletion.error).toMatch(/1 of 3 objects could not be deleted \(SlowDown/);
    expect(bucket.keysFor(WITHDRAWING)).toEqual([stuck]);

    // Not silently skipped: the request is on record as owed, with its reason.
    const owed = await getPendingDeletion(WITHDRAWING);
    expect(owed).not.toBeNull();
    expect(owed!.lastError).toMatch(/could not be deleted/);

    // Rows stay so the retry can find what is left; exports leave them out.
    const counts = await researchRowCounts(WITHDRAWING, mine.sessionIds, mine.jobId);
    expect(counts.sessions).toBe(2);
    expect(counts.sequences).toBe(1);
    const exported = (await collectExportRows()).filter((r) => SIGNERS.includes(r.signerId));
    expect(new Set(exported.map((r) => r.signerId))).toEqual(new Set([STAYING]));

    // Re-consenting now would let the owed deletion take new contributions.
    await expect(
      grantConsent({ signerId: WITHDRAWING, consentVersion: "v1", scopes: ["participation"] }, bucket),
    ).rejects.toBeInstanceOf(DeletionPendingError);

    // Storage recovers; the sweep finishes the job and counts each object once.
    bucket.refuse.clear();
    const outcomes = (await retryPendingDeletions(bucket)).filter((o) => o.requestId === owed!.id);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].status).toBe("complete");
    expect(outcomes[0].objectsDeleted).toBe(3);
    expect(bucket.keysFor(WITHDRAWING)).toEqual([]);
    expect(await researchRowCounts(WITHDRAWING, mine.sessionIds, mine.jobId)).toEqual(NONE);
    expect(await getPendingDeletion(WITHDRAWING)).toBeNull();

    const d = await db();
    const [request] = await d.select().from(dataDeletionRequests).where(eq(dataDeletionRequests.id, owed!.id));
    // Withdrawal, the refused re-consent (which retries first), and the sweep.
    expect(request.attempts).toBe(3);
    expect(request.lastError).toBeNull();

    // With nothing owed, the signer may take part again.
    await grantConsent({ signerId: WITHDRAWING, consentVersion: "v1", scopes: ["participation"] }, bucket);
    expect(isConsentCurrent(await getCurrentConsent(WITHDRAWING))).toBe(true);
  });

  it("does not call a deletion done when the bucket cannot be listed", async () => {
    bucket.listingFails = true;
    const result = await withdrawConsent(WITHDRAWING, bucket);

    expect(result.deletion.status).toBe("pending");
    expect(result.deletion.error).toMatch(/could not be listed/);
    // The known keys still went; the orphan, which only the listing can find, is what is owed.
    expect(bucket.keysFor(WITHDRAWING)).toEqual([sequenceObjectKey({ signerId: WITHDRAWING, sessionId: "orphan" })]);
    expect((await researchRowCounts(WITHDRAWING, mine.sessionIds, mine.jobId)).sessions).toBe(2);

    bucket.listingFails = false;
    const retried = await retrySignerDeletion(WITHDRAWING, bucket);
    expect(retried!.status).toBe("complete");
    expect(bucket.keysFor(WITHDRAWING)).toEqual([]);
    expect(await researchRowCounts(WITHDRAWING, mine.sessionIds, mine.jobId)).toEqual(NONE);
  });

  it("retries an unfinished deletion when the signer withdraws again", async () => {
    const stuck = sequenceObjectKey({ signerId: WITHDRAWING, sessionId: mine.sessionIds[0] });
    bucket.refuse.add(stuck);
    const first = await withdrawConsent(WITHDRAWING, bucket);
    expect(first.deletion.status).toBe("pending");

    bucket.refuse.clear();
    const second = await withdrawConsent(WITHDRAWING, bucket);
    // The same request is finished rather than a second one opened.
    expect(second.deletion.requestId).toBe(first.deletion.requestId);
    expect(second.deletion.status).toBe("complete");
    expect(await researchRowCounts(WITHDRAWING, mine.sessionIds, mine.jobId)).toEqual(NONE);
  });
});
