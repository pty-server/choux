import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [svelte()],
  test: {
    include: ["tests/**/*.test.mjs"],
    setupFiles: ["./src/kernel/storage/setup.ts"],
    testTimeout: 30000,
    hookTimeout: 15000,
  },
});
