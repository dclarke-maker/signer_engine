import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  describeError,
  removeSequenceObjects,
  summarizeObjectFailures,
  type SequenceStore,
} from "../server/data-deletion-service";
import { sequenceObjectKey, signerSequencePrefix } from "../server/sequence-storage";

function storeRefusing(refused: Set<string>) {
  const removed: string[] = [];
  const store: SequenceStore = {
    listSignerKeys: async () => [],
    remove: async (key) => {
      if (refused.has(key)) throw Object.assign(new Error("We encountered an internal error"), { code: "InternalError" });
      removed.push(key);
    },
  };
  return { store, removed };
}

describe("signer storage prefix", () => {
  it("holds every key written for that signer", () => {
    const key = sequenceObjectKey({ signerId: 1, sessionId: "abc" });
    expect(key.startsWith(signerSequencePrefix(1))).toBe(true);
  });

  it("does not reach another signer whose id shares its digits", () => {
    // Deleting signer 1 must never touch signer 12's recordings.
    const other = sequenceObjectKey({ signerId: 12, sessionId: "abc" });
    expect(other.startsWith(signerSequencePrefix(1))).toBe(false);
  });
});

describe("object removal on withdrawal", () => {
  it("keeps going past a refused key and names exactly what is left", async () => {
    const { store, removed } = storeRefusing(new Set(["b"]));
    const result = await removeSequenceObjects(["a", "b", "c"], store);
    expect(result.deleted).toEqual(["a", "c"]);
    expect(removed).toEqual(["a", "c"]);
    expect(result.failed).toEqual([{ key: "b", reason: "InternalError: We encountered an internal error" }]);
  });

  it("removes a key once even when the database and the listing both name it", async () => {
    const { store, removed } = storeRefusing(new Set());
    await removeSequenceObjects(["a", "a", "b"], store);
    expect(removed).toEqual(["a", "b"]);
  });

  it("reports a refusal rather than staying silent", () => {
    expect(
      summarizeObjectFailures({
        listingError: null,
        failed: [{ reason: "InternalError: boom" }],
        total: 3,
      }),
    ).toBe("1 of 3 objects could not be deleted (InternalError: boom).");
  });

  it("treats an unreadable listing as unfinished even when every known key went", () => {
    // Without the listing, an orphaned upload under the prefix could survive.
    const summary = summarizeObjectFailures({
      listingError: "ECONNREFUSED: connect failed",
      failed: [],
      total: 0,
    });
    expect(summary).toMatch(/could not be listed/);
  });

  it("calls a clean run clean", () => {
    expect(summarizeObjectFailures({ listingError: null, failed: [], total: 4 })).toBeNull();
  });

  it("records an error's code and message, bounded, and nothing else", () => {
    const error = Object.assign(new Error("x".repeat(500)), { code: "AccessDenied", extra: "secret" });
    const text = describeError(error);
    expect(text.startsWith("AccessDenied: ")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(200);
    expect(text).not.toContain("secret");
  });
});

describe("participant copy", () => {
  const promise = /recordings (will be|are then) deleted and left\s+out of every dataset prepared after that/;

  it("tells the signer on the consent screen that withdrawal deletes their recordings", () => {
    const source = readFileSync("app/consent.tsx", "utf8").replace(/\s+/g, " ");
    expect(source).toMatch(promise);
    expect(source).toMatch(/already published or a model already trained cannot be changed/);
    expect(source).not.toMatch(/removes your contributions from the research dataset/);
  });

  it("says the same thing in Settings, where the withdrawal happens", () => {
    const source = readFileSync("app/(tabs)/settings.tsx", "utf8").replace(/\s+/g, " ");
    expect(source).toMatch(promise);
    expect(source).not.toMatch(/are then excluded from the research dataset/);
  });
});
