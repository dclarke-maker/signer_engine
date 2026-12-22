/**
 * Retries every deletion a withdrawal still owes, and reports what is left.
 *
 *   DATABASE_URL=mysql://... pnpm deletions:retry
 *
 * The server's own sweep does this every fifteen minutes; this is for an
 * operator who has just fixed a storage fault and wants to see it finish, or
 * who needs to confirm nothing is owed before preparing a dataset. Exits 1
 * while anything remains, so it can gate a script.
 */
import { retryPendingDeletions } from "../server/data-deletion-service";

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required. Nothing was retried.");
    process.exit(1);
  }

  const outcomes = await retryPendingDeletions();
  if (outcomes.length === 0) {
    console.log("No withdrawal deletions are owed.");
    return;
  }

  const pending = outcomes.filter((o) => o.status === "pending");
  console.log(
    `Retried ${outcomes.length} deletion requests: ` +
      `${outcomes.length - pending.length} complete, ${pending.length} still pending.`,
  );
  for (const o of pending) {
    console.log(
      `  request ${o.requestId}: ${o.objectsRemaining} objects remain. ${o.error ?? ""}`,
    );
  }
  if (pending.length > 0) process.exit(1);
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
