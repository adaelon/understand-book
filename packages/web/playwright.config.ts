import { defineConfig } from "@playwright/test";

const port = process.env.PLAYWRIGHT_PORT || "4174";

export default defineConfig({
  testDir: "./playwright",
  timeout: 30_000,
  use: { baseURL: `http://127.0.0.1:${port}` },
  webServer: {
    command: `pnpm dev --host 127.0.0.1 --port ${port}`,
    url: `http://127.0.0.1:${port}/paper-minimap-visual.html`,
    reuseExistingServer: true,
  },
});
