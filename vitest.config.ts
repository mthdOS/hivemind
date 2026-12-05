import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(__dirname, "src") },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
    env: {
      NODE_ENV: "test",
      LOG_LEVEL: "error",
      FABRIC_URL: "http://fabric.invalid",
      FABRIC_API_KEY: "test",
      OPENROUTER_API_KEY: "test",
    },
  },
});
