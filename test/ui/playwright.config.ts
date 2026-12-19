import { chromium, defineConfig } from "@playwright/test";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

function resolveChromiumExecutable(): string | undefined {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (override && existsSync(override)) return override;
  try {
    const preferred = chromium.executablePath();
    if (existsSync(preferred)) return undefined;
  } catch {
    // fall through to probing installed Playwright cache
  }
  const cacheDir = process.env.PLAYWRIGHT_BROWSERS_PATH || "/opt/ms-playwright";
  if (!existsSync(cacheDir)) return undefined;
  const shells = readdirSync(cacheDir)
    .filter((entry) => entry.startsWith("chromium_headless_shell-"))
    .sort()
    .reverse();
  for (const dir of shells) {
    const candidate = join(
      cacheDir,
      dir,
      "chrome-headless-shell-linux64",
      "chrome-headless-shell"
    );
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const port = Number(process.env.UI_PORT ?? 4173);
const baseURL = `http://127.0.0.1:${port}`;
const executablePath = resolveChromiumExecutable();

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
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  webServer: {
    command: `bun test/ui/server.ts`,
    cwd: resolve(import.meta.dirname, "..", ".."),
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: { UI_PORT: String(port) },
  },
});
