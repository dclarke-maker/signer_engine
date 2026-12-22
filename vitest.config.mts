import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./", import.meta.url)),
      "@shared": fileURLToPath(new URL("./shared/", import.meta.url)),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // The DB-backed suites share one database, and some reset whole tables
    // (export-collect clears every sequence and tag), so run in parallel they
    // delete each other's fixtures mid-test. Without a database they skip,
    // and the unit suites keep running in parallel.
    fileParallelism: !process.env.DATABASE_URL,
  },
});
