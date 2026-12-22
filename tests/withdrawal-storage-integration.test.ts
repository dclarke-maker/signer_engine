import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import {
  listSignerSequenceKeys,
  putLandmarkSequence,
  removeLandmarkSequence,
  sequenceObjectKey,
} from "../server/sequence-storage";

const SIGNER = 8201;
const NEIGHBOUR = 82011;

/**
 * Runs the listing and removal withdrawal relies on against a real object
 * store. Skipped unless one is configured:
 *   OBJECT_STORAGE_ENDPOINT=http://127.0.0.1:9010 pnpm vitest run tests/withdrawal-storage-integration.test.ts
 */
describe.skipIf(!process.env.OBJECT_STORAGE_ENDPOINT)("withdrawal storage", () => {
  it("lists only the signer's own objects and removes them idempotently", async () => {
    const data = gzipSync(Buffer.from(JSON.stringify({ frames: [] })));
    const mine = [
      sequenceObjectKey({ signerId: SIGNER, sessionId: "one" }),
      sequenceObjectKey({ signerId: SIGNER, sessionId: "two" }),
    ];
    const theirs = sequenceObjectKey({ signerId: NEIGHBOUR, sessionId: "one" });
    for (const key of [...mine, theirs]) await putLandmarkSequence({ key, data });

    expect((await listSignerSequenceKeys(SIGNER)).sort()).toEqual([...mine].sort());

    for (const key of mine) await removeLandmarkSequence(key);
    // Already gone: a retry must not fail on what the last attempt removed.
    await removeLandmarkSequence(mine[0]);

    expect(await listSignerSequenceKeys(SIGNER)).toEqual([]);
    expect(await listSignerSequenceKeys(NEIGHBOUR)).toEqual([theirs]);
    await removeLandmarkSequence(theirs);
  });
});
