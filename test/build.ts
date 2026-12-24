import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Runs once before the tests: compile src/ to dist/. The stdio tests start
 * dist/index.js as a child process, and a test that quietly skips itself
 * when dist/ is missing is a test that does not run in the one place it matters.
 */
export default function build(): void {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { cwd: root, stdio: "inherit" });
}
