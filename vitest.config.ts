import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.{ts,tsx}"],
    // Live-model checks run only when explicitly opted in with AGENT_LIVE.
    exclude: process.env.AGENT_LIVE
      ? configDefaults.exclude
      : [...configDefaults.exclude, "tests/live/**"],
    environment: "node",
    setupFiles: ["tests/setup/sidebar-open.ts"],
  },
});
