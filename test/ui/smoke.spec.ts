import { expect, test, type Page } from "@playwright/test";

test.describe.configure({ mode: "serial" });

async function useDevelopment(page: Page): Promise<void> {
  await page.goto("/");
  const env = page.locator("#env-select");
  await expect(env).toHaveValue("development");
  await expect(page.locator("#env-note")).toContainText("development");
}

test.beforeEach(async ({ page }) => {
  await useDevelopment(page);
});

test("creates a workflow from the UI", async ({ page }) => {
  await page.getByTestId("new-workflow").click();
  await page.getByTestId("new-workflow-name").fill("ui-created");
  await page.getByTestId("new-workflow-template").selectOption("blank");
  await page.locator("#dlg-foot button", { hasText: "Create" }).click();
  await expect(page.locator("h1")).toHaveText("ui-created");
  await expect(page.getByTestId("workflow-card").filter({ hasText: "ui-created" })).toHaveCount(0);
  await page.goto("/#/");
  await expect(page.locator('[data-workflow="ui-created"]')).toBeVisible();
});

test("deploys, lists versions and rolls back", async ({ page }) => {
  await page.goto("/#/workflows/ui-demo");
  await expect(page.getByTestId("deploy-workflow")).toBeVisible();

  await page.getByTestId("deploy-workflow").click();
  await page.locator("#deploy-note").fill("first release");
  await page.locator("#dlg-foot button", { hasText: "Deploy" }).click();
  await expect(page.locator(".toast", { hasText: "Deployed v1" })).toBeVisible();
  await expect(page.locator(".badge", { hasText: "deployed v1" })).toBeVisible();

  await page.getByTestId("deploy-workflow").click();
  await page.locator("#deploy-note").fill("second release");
  await page.locator("#dlg-foot button", { hasText: "Deploy" }).click();
  await expect(page.locator(".toast", { hasText: "Deployed v2" })).toBeVisible();

  await page.getByTestId("open-versions").click();
  const versions = page.getByTestId("version-list");
  await expect(versions).toContainText("second release");
  await expect(versions).toContainText("v2");

  page.once("dialog", (dialog) => void dialog.accept());
  await page.locator('[data-rollback="1"]').click();
  await expect(page.locator(".toast", { hasText: "Activated v1" })).toBeVisible();
  await expect(page.locator(".badge", { hasText: "deployed v1" })).toBeVisible();
});

test("production is read-only and can trigger a deployed workflow", async ({ page }) => {
  await page.locator("#env-select").selectOption("production");
  await expect(page.locator("#env-note")).toContainText("production");

  await page.goto("/#/workflows/ui-demo");
  await expect(page.locator(".banner.warn")).toContainText("Production is read-only");
  await expect(page.getByTestId("deploy-workflow")).toHaveCount(0);
  await expect(page.locator("#add-last")).toHaveCount(0);
  await expect(page.getByTestId("trigger-workflow")).toBeVisible();

  await page.getByTestId("trigger-workflow").click();
  await page.locator("#dlg-foot button", { hasText: "Trigger" }).click();
  await expect(page).toHaveURL(/#\/runs\/run_/);
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", /succeeded|running/);
});

test("runs a workflow and streams logs over SSE", async ({ page }) => {
  await page.goto("/#/workflows/ui-slow");
  await page.getByTestId("run-workflow").click();
  await page.locator("#dlg-foot button", { hasText: "Run" }).click();
  await expect(page).toHaveURL(/#\/runs\/run_/);

  await page.locator('[data-run-tab="logs"]').click();
  await expect(page.getByTestId("run-logs")).toContainText("start", { timeout: 5_000 });
  await expect(page.getByTestId("run-logs")).toContainText("ok (", { timeout: 15_000 });
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "succeeded");
});

test("code-first workflows stay read-only in the builder", async ({ page }) => {
  await page.goto("/#/workflows/ui-code");
  await expect(page.locator(".badge", { hasText: "code-first" })).toBeVisible();
  await expect(page.getByTestId("deploy-workflow")).toHaveCount(0);

  await page.getByTestId("run-workflow").click();
  await page.locator("#dlg-foot button", { hasText: "Run" }).click();
  await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "succeeded", {
    timeout: 15_000,
  });

  await page.goto("/#/workflows/ui-code");
  await expect(page.locator("#canvas-body")).toContainText("lookup");
  await expect(page.locator("#add-last")).toHaveCount(0);
});

test("cron trigger editor previews the next runs", async ({ page }) => {
  await page.goto("/#/workflows/ui-demo");
  await page.getByTestId("edit-triggers").click();
  await page.locator("#trigger-add-type").selectOption("cron");
  await page.locator("#trigger-add").click();

  const row = page.locator("[data-trigger]").last();
  await row.locator('[data-f="schedule"]').fill("*/15 * * * *");
  await expect(row.locator("[data-cron-preview]")).toContainText("Next:", { timeout: 8_000 });

  await page.locator("#dlg-foot button", { hasText: "Save triggers" }).click();
  await expect(page.locator(".toast", { hasText: "Triggers saved" })).toBeVisible();
});

test("secrets page adds a secret and no longer offers copying", async ({ page }) => {
  await page.goto("/#/secrets");
  await expect(page.getByTestId("add-secret")).toBeVisible();
  await expect(page.getByTestId("copy-secrets")).toHaveCount(0);
  await expect(page.locator("button", { hasText: /^Copy to / })).toHaveCount(0);

  await page.getByTestId("add-secret").click();
  await page.locator("#secret-name").fill("UI_TOKEN");
  await page.locator("#secret-value").fill("ui-secret-value");
  await page.locator("#dlg-foot button", { hasText: "Save" }).click();
  await expect(page.locator(".toast", { hasText: "Secret saved" })).toBeVisible();
  await expect(page.locator("tr", { hasText: "UI_TOKEN" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText("ui-secret-value");
});

test("retention settings can be saved from the UI", async ({ page }) => {
  await page.goto("/#/settings");
  await page.locator("#set-retention").fill("7");
  await page.locator("#set-retention-save").click();
  await expect(page.locator(".toast", { hasText: "Retention saved" })).toBeVisible();
  await expect(page.locator("#set-retention")).toHaveValue("7");
});
