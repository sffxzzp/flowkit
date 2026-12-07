import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";

const port = Number(process.env.UI_PORT ?? 4173);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: resolve(import.meta.dirname),
  testMatch: "*.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: {
    baseURL,
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: `node test/ui/server.ts`,
    cwd: resolve(import.meta.dirname, "..", ".."),
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: { UI_PORT: String(port) },
  },
});
