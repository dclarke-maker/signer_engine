import { and, desc, eq, isNull } from "drizzle-orm";

import { consentRecords } from "../drizzle/schema";
import {
  objectStorageSequenceStore,
  openDeletionRequest,
  retrySignerDeletion,
  runDeletion,
  type SequenceStore,
} from "./data-deletion-service";
import { getDb } from "./db";

/** Bump when the participant-facing consent text changes materially. */
export const CURRENT_CONSENT_VERSION = "v1";

export const CONSENT_SCOPES = ["participation", "workshop_calibration"] as const;
export type ConsentScope = (typeof CONSENT_SCOPES)[number];

type ConsentShape = {
  consentVersion: string;
  withdrawnAt: Date | null;
  scopes: string;
};

export function parseScopes(raw: string): ConsentScope[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((s): s is ConsentScope =>
      (CONSENT_SCOPES as readonly unknown[]).includes(s),
    );
  } catch {
    return [];
  }
}

/**
 * A grant is current only if it exists, was made against the version in force,
 * and has not been withdrawn. A protocol amendment therefore invalidates prior
 * grants rather than silently reinterpreting them as agreement to new terms.
 */
export function isConsentCurrent(
  record: ConsentShape | null,
  version = CURRENT_CONSENT_VERSION,
): boolean {
  if (!record) return false;
  if (record.withdrawnAt !== null) return false;
  return record.consentVersion === version;
}

async function requireDb() {
  const db = await getDb();
  if (!db) throw new Error("The consent database is not configured.");
  return db;
}

export async function getCurrentConsent(signerId: number) {
  const db = await requireDb();
  const row = (
    await db
      .select()
      .from(consentRecords)
      .where(and(eq(consentRecords.signerId, signerId), isNull(consentRecords.withdrawnAt)))
      .orderBy(desc(consentRecords.grantedAt))
      .limit(1)
  )[0];
  return row ?? null;
}

/**
 * Thrown when a signer re-consents while deletion from an earlier withdrawal
 * is still owed. Granting then would let the pending deletion - which works by
 * signer, not by date - take the new contributions with it.
 */
export class DeletionPendingError extends Error {
  constructor() {
    super(
      "Your earlier withdrawal is still being processed and your recordings are still " +
        "being deleted. Please try again later.",
    );
    this.name = "DeletionPendingError";
  }
}

export async function grantConsent(
  input: {
    signerId: number;
    consentVersion: string;
    scopes: ConsentScope[];
  },
  store: SequenceStore = objectStorageSequenceStore,
) {
  const db = await requireDb();
  const owed = await retrySignerDeletion(input.signerId, store);
  if (owed && owed.status === "pending") throw new DeletionPendingError();

  // Supersede any standing grant so a signer never holds two live records.
  await db
    .update(consentRecords)
    .set({ withdrawnAt: new Date() })
    .where(and(eq(consentRecords.signerId, input.signerId), isNull(consentRecords.withdrawnAt)));

  await db.insert(consentRecords).values({
    signerId: input.signerId,
    consentVersion: input.consentVersion,
    scopes: JSON.stringify(input.scopes),
  });

  return { granted: true as const, consentVersion: input.consentVersion, scopes: input.scopes };
}

/**
 * Withdraws consent and deletes the signer's research data.
 *
 * The withdrawal and the deletion request commit together, before any deletion
 * is attempted, so a storage fault can delay deletion but never lose the
 * withdrawal or the fact that deletion is owed. consent_records rows are kept
 * as the audit trail. Calling this again retries an unfinished deletion.
 */
export async function withdrawConsent(
  signerId: number,
  store: SequenceStore = objectStorageSequenceStore,
) {
  const db = await requireDb();
  const requestId = await db.transaction(async (tx) => {
    await tx
      .update(consentRecords)
      .set({ withdrawnAt: new Date() })
      .where(and(eq(consentRecords.signerId, signerId), isNull(consentRecords.withdrawnAt)));
    return openDeletionRequest(tx, signerId);
  });
  const deletion = await runDeletion(requestId, store);
  return { granted: false as const, deletion };
}

/** Capture is unreachable without a current grant. Throws otherwise. */
export async function requireCurrentConsent(signerId: number) {
  const record = await getCurrentConsent(signerId);
  if (!isConsentCurrent(record)) {
    throw new Error("Research consent is required before capture.");
  }
  return record!;
}
