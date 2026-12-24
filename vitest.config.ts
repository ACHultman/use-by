import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // test/stdio.test.ts runs the compiled server, so compile it first.
    globalSetup: ["test/build.ts"],
    testTimeout: 20_000,
  },
});
