import { expect, test, type Page } from "@playwright/test";

test.describe.configure({ mode: "serial" });

async function openBuilder(page: Page, name: string): Promise<void> {
  await page.goto(`/#/workflows/${encodeURIComponent(name)}`);
  await expect(page.getByTestId("builder")).toBeVisible();
}

async function replaceEditorCode(page: Page, code: string): Promise<void> {
  const content = page.locator(".cm-editor .cm-content");
  await expect(content).toBeVisible();
  await content.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.insertText(code);
  await expect
    .poll(() => page.evaluate(() => (window as any).FlowkitEditor?.getValue?.() ?? ""))
    .toBe(code);
}

async function appendEditorCode(page: Page, addition: string): Promise<void> {
  const content = page.locator(".cm-editor .cm-content");
  await expect(content).toBeVisible();
  await content.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(addition);
  await expect
    .poll(() => page.evaluate(() => (window as any).FlowkitEditor?.getValue?.() ?? ""))
    .toContain(addition.trim());
}

async function editorValue(page: Page): Promise<string> {
  return page.evaluate(() => (window as any).FlowkitEditor?.getValue?.() ?? "");
}

const stepCode = `export default defineComponent({
  async run({ $ }) {
    $.log("hello from step test");
    $.export("answer", 42);
    return { ok: true };
  },
});
`;

test("defaults to Obsidian Dark and toggles a persisted light/dark theme", async ({ page }) => {
  await page.goto("/");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-theme", "dark");
  await expect(html).toHaveAttribute("data-lang", "en");

  await page.getByTestId("theme-toggle").click();
  await expect(html).toHaveAttribute("data-theme", "light");
  expect(await page.evaluate(() => localStorage.getItem("flowkit.theme"))).toBe("light");

  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "light");
  await page.getByTestId("theme-toggle").click();
  await expect(html).toHaveAttribute("data-theme", "dark");
  expect(await page.evaluate(() => localStorage.getItem("flowkit.theme"))).toBe("dark");
});

test("creates a workflow, adds a step, edits and saves it, then tests it with logs", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByTestId("new-workflow").click();
  await expect(page.getByTestId("new-workflow-dialog")).toBeVisible();
  await page.getByTestId("new-workflow-name").fill("ui-created");
  await page.getByTestId("new-workflow-template").selectOption("blank");
  await page.getByTestId("create-workflow-submit").click();

  await expect(page).toHaveURL(/#\/workflows\/ui-created$/);
  await expect(page.getByTestId("builder")).toBeVisible();
  await expect(page.getByTestId("step-node")).toHaveCount(1);

  await page.getByTestId("add-step").click();
  await page.getByTestId("add-step-node").click();
  await expect(page.getByTestId("step-node")).toHaveCount(2);
  await expect(page.getByTestId("step-name")).toHaveValue("step_2");

  await replaceEditorCode(page, stepCode);
  await expect(page.getByTestId("step-dirty")).toBeVisible();
  await page.getByTestId("save-step").click();
  await expect(page.getByTestId("step-dirty")).toBeHidden();
  await expect(page.locator('[data-testid="step-node"][data-step="step_2"]')).not.toHaveClass(
    /has-draft/
  );

  await page.getByTestId("test-step").click();
  await expect(page.getByTestId("execution-drawer")).toHaveClass(/open/);
  await expect(page.getByTestId("test-exports")).toContainText('"answer": 42', {
    timeout: 15_000,
  });
  await expect(page.getByTestId("test-exports")).toContainText('"$return_value"');
  await expect(page.getByTestId("drawer-panel-test")).toContainText("hello from step test");
});

test("toggles Active/Paused, returns 503 for paused webhooks, and still allows manual runs", async ({
  page,
  request,
}) => {
  await openBuilder(page, "ui-demo");
  const toggle = page.getByTestId("toggle-enabled");
  await expect(toggle).toHaveAttribute("aria-checked", "true");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");

  const pausedHook = await request.post("/hooks/ui-demo", { data: { paused: true } });
  expect(pausedHook.status()).toBe(503);
  expect((await pausedHook.json()).error).toBe("workflow is paused");

  const manual = await request.post("/api/workflows/ui-demo/run", {
    data: { payload: { manual: true } },
  });
  expect(manual.status()).toBe(202);
  const { runId } = await manual.json();
  expect(runId).toMatch(/^run_/);
  await expect
    .poll(
      async () => {
        const res = await request.get(`/api/runs/${runId}`);
        return (await res.json()).run?.status;
      },
      { timeout: 15_000 }
    )
    .toBe("succeeded");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  const activeHook = await request.post("/hooks/ui-demo", { data: { resumed: true } });
  expect(activeHook.status()).toBe(202);
});

test("saves snapshots v1/v2, shows a diff, and rolls back with an automatic backup snapshot", async ({
  page,
}) => {
  await openBuilder(page, "ui-demo");

  await page.getByTestId("save-snapshot").click();
  await expect(page.getByTestId("snapshot-dialog")).toBeVisible();
  await page.getByTestId("snapshot-note").fill("first snapshot");
  await page.getByTestId("save-snapshot-confirm").click();
  await expect(page.locator("#toast")).toContainText("Saved snapshot v1");
  await expect(page.getByTestId("open-versions")).toContainText("v1");

  await appendEditorCode(page, "\n// changed after v1");
  await expect(page.getByTestId("step-dirty")).toBeVisible();
  await page.getByTestId("save-step").click();
  await expect(page.getByTestId("step-dirty")).toBeHidden();
  await expect(page.getByTestId("open-versions")).toContainText("modified");

  await page.getByTestId("save-snapshot").click();
  await page.getByTestId("snapshot-note").fill("second snapshot");
  await page.getByTestId("save-snapshot-confirm").click();
  await expect(page.locator("#toast")).toContainText("Saved snapshot v2");
  await expect(page.getByTestId("open-versions")).toContainText("v2");

  await appendEditorCode(page, "\n// live edit before rollback");
  await expect(page.getByTestId("step-dirty")).toBeVisible();
  await page.getByTestId("save-step").click();
  await expect(page.getByTestId("step-dirty")).toBeHidden();
  await expect(page.getByTestId("open-versions")).toContainText("modified");

  await page.getByTestId("open-versions").click();
  await expect(page.getByTestId("versions-drawer")).toBeVisible();
  const versions = page.getByTestId("version-list");
  await expect(versions).toContainText("first snapshot");
  await expect(versions).toContainText("second snapshot");
  await expect(page.getByTestId("version-row")).toHaveCount(2);

  await page.getByTestId("diff-version-1").click();
  const diff = page.getByTestId("version-diff");
  await expect(diff.locator('[data-diff-step="echo"]')).toHaveAttribute(
    "data-diff-status",
    "changed"
  );

  await page.getByTestId("rollback-version-1").click();
  const confirm = page.getByTestId("confirm-dialog");
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("automatic backup");
  await confirm.locator("#dlg-foot button").last().click();

  await expect(page.locator("#toast")).toContainText("Rolled back to v1");
  await expect(page.locator("#toast")).toContainText("Backup snapshot v3 created");
  await expect(page.locator('[data-testid="version-row"][data-version="1"]')).toHaveClass(
    /current/
  );
  await expect(page.locator('[data-testid="version-row"][data-version="3"]')).toBeVisible();
  await expect(page.getByTestId("version-list")).toContainText("Auto-backup before rollback to v1");
  await expect.poll(() => editorValue(page)).not.toContain("live edit before rollback");
  await expect.poll(() => editorValue(page)).toContain("echoed");

  await page.getByTestId("close-versions").click();
  await expect(page.getByTestId("versions-drawer")).not.toHaveClass(/open/);
});

test("runs a workflow inline and streams step logs and status over SSE", async ({ page }) => {
  await openBuilder(page, "ui-slow");
  await page.getByTestId("run-workflow").click();
  await expect(page.getByTestId("execution-drawer")).toHaveClass(/open/);
  await expect(page.getByTestId("run-id")).toContainText(/^run_/);
  await expect(page.getByTestId("run-sse-logs")).toContainText("starting", { timeout: 8_000 });
  await expect(page.locator('[data-testid="run-steps"] [data-step="wait"]')).toHaveAttribute(
    "data-status",
    "succeeded",
    { timeout: 15_000 }
  );
  await expect(
    page.locator('[data-testid="step-node"][data-step="wait"] [data-run-status="succeeded"]')
  ).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("open-run-detail")).toBeVisible();

  await page.getByTestId("open-run-detail").click();
  await expect(page).toHaveURL(/#\/runs\/run_/);
  await page.locator('[data-testid="run-step"][data-run-step="wait"]').click();
  await expect(page.locator('[data-run-tab="logs"]')).toHaveClass(/active/);
  await expect(page.getByTestId("run-logs")).toContainText("starting");
});

test("edits triggers inline and previews the next cron runs", async ({ page }) => {
  await openBuilder(page, "ui-demo");
  await page.getByTestId("edit-triggers").click();
  await expect(page.getByTestId("trigger-editor")).toBeVisible();
  await expect(page.getByTestId("trigger-row")).toHaveCount(2);

  await page.getByTestId("trigger-add-type").selectOption("cron");
  await page.getByTestId("trigger-add").click();
  const rows = page.getByTestId("trigger-row");
  await expect(rows).toHaveCount(3);

  const row = rows.last();
  await expect(row.locator("[data-trigger-type]")).toHaveValue("cron");
  await row.locator('[data-f="schedule"]').fill("*/15 * * * *");
  await expect(row.locator("[data-cron-preview]")).toContainText("Next:", { timeout: 8_000 });

  await page.getByTestId("trigger-save").click();
  await expect(page.locator("#toast")).toContainText("Triggers saved");
  await expect(page.getByTestId("trigger-row")).toHaveCount(3);
  await expect(page.getByTestId("trigger-card")).toContainText("*/15 * * * *");
});

test("adds a secret and never renders its plaintext value", async ({ page }) => {
  await page.goto("/#/secrets");
  await expect(page.getByTestId("add-secret")).toBeVisible();
  await expect(page.locator("button", { hasText: /^Copy to / })).toHaveCount(0);

  await page.getByTestId("add-secret").click();
  await page.getByTestId("secret-name").fill("UI_TOKEN");
  await page.getByTestId("secret-value").fill("ui-secret-value");
  await page.getByTestId("save-secret").click();

  await expect(page.locator("#toast")).toContainText("Secret saved");
  await expect(page.locator('[data-testid="secret-row"][data-secret-name="UI_TOKEN"]')).toBeVisible();
  await expect(page.locator("body")).not.toContainText("ui-secret-value");
});

test("saves error and retention settings with one button and can prune", async ({ page }) => {
  await page.goto("/#/settings");
  await expect(page.getByTestId("save-settings")).toHaveCount(1);
  await expect(page.getByTestId("download-backup")).toHaveAttribute("href", "/api/backup");
  await expect(page.getByTestId("download-backup")).toHaveAttribute("download", "flowkit.db");

  await page.getByTestId("settings-error-event").fill("ui_errors");
  await page.getByTestId("settings-alert-after").fill("2");
  await page.getByTestId("settings-retention-days").fill("7");
  await page.getByTestId("save-settings").click();
  await expect(page.locator("#toast")).toContainText("Settings saved");

  await page.reload();
  await expect(page.getByTestId("settings-error-event")).toHaveValue("ui_errors");
  await expect(page.getByTestId("settings-alert-after")).toHaveValue("2");
  await expect(page.getByTestId("settings-retention-days")).toHaveValue("7");

  await page.getByTestId("prune-now").click();
  await expect(page.locator("#toast")).toContainText(/Pruned|Nothing to prune/);
  await expect(page.getByTestId("db-size")).toBeVisible();
});

test("switches language live without losing an unsaved Builder draft", async ({ page }) => {
  await openBuilder(page, "ui-demo");
  const draftMarker = "// draft survives language switch";
  await appendEditorCode(page, `\n${draftMarker}`);
  await expect(page.getByTestId("step-dirty")).toBeVisible();
  const before = await editorValue(page);
  expect(before).toContain(draftMarker);

  const html = page.locator("html");
  await page.getByTestId("lang-zh").click();
  await expect(html).toHaveAttribute("data-lang", "zh");
  await expect(html).toHaveAttribute("lang", "zh-CN");
  await expect(page.getByTestId("nav-workflows")).toContainText("工作流");
  await expect(page.getByTestId("step-dirty")).toBeVisible();
  await expect.poll(() => editorValue(page)).toContain(draftMarker);

  await page.getByTestId("lang-en").click();
  await expect(html).toHaveAttribute("data-lang", "en");
  await expect(page.getByTestId("nav-workflows")).toContainText("Workflows");
  await expect(page.getByTestId("step-dirty")).toBeVisible();
  await expect.poll(() => editorValue(page)).toContain(draftMarker);

  await page.getByTestId("restore-step").click();
  await expect(page.getByTestId("step-dirty")).toBeHidden();
});

test("switches theme inside the Builder and keeps CodeMirror content and colors synced", async ({
  page,
}) => {
  await openBuilder(page, "ui-demo");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-theme", "dark");
  const gutter = page.locator(".cm-editor .cm-gutters");
  await expect(gutter).toBeVisible();
  const darkGutter = await gutter.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(darkGutter).toBe("rgb(10, 11, 16)");
  const before = await editorValue(page);

  await page.getByTestId("theme-toggle").click();
  await expect(html).toHaveAttribute("data-theme", "light");
  await expect
    .poll(() => gutter.evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe("rgb(248, 249, 252)");
  expect(await editorValue(page)).toBe(before);
  expect(await page.evaluate(() => (window as any).FlowkitEditor?.theme ?? null)).toBe(
    "light"
  );

  await page.getByTestId("theme-toggle").click();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await expect
    .poll(() => gutter.evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe("rgb(10, 11, 16)");
  expect(await editorValue(page)).toBe(before);
});

test("opens the command palette with Ctrl/Cmd+K and navigates by keyboard", async ({ page }) => {
  await page.goto("/");
  await page.keyboard.press("Control+K");
  const palette = page.getByTestId("command-palette");
  await expect(palette).toBeVisible();
  const input = page.getByTestId("palette-input");
  await expect(input).toBeFocused();

  await input.fill("ui-demo");
  const workflowItem = page.locator('[data-testid="palette-item"][data-action-id="workflow-ui-demo"]');
  await expect(workflowItem).toBeVisible();
  await workflowItem.click();
  await expect(page).toHaveURL(/#\/workflows\/ui-demo$/);
  await expect(page.getByTestId("builder")).toBeVisible();

  await page.getByTestId("open-palette").click();
  await expect(palette).toBeVisible();
  await input.fill("settings");
  await expect(
    page.locator('[data-testid="palette-item"][data-action-id="page-settings"]')
  ).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(page.getByTestId("save-settings")).toBeVisible();
});

test("keeps code-first workflows read-only while allowing runs", async ({ page }) => {
  await openBuilder(page, "ui-code");
  await expect(page.getByTestId("codefirst-badge")).toBeVisible();
  await expect(page.getByTestId("add-step")).toHaveCount(0);

  await expect(page.locator(".cm-editor .cm-content")).toBeVisible();
  await expect.poll(() => editorValue(page)).toContain("defineWorkflow");
  await expect(page.getByTestId("step-name")).toBeDisabled();
  await expect(page.getByTestId("save-step")).toHaveCount(0);
  await expect(page.getByTestId("test-step")).toHaveCount(0);

  await page.getByTestId("run-workflow").click();
  await expect(page.getByTestId("run-id")).toContainText(/^run_/);
  await expect(page.locator('[data-testid="run-steps"] [data-step="lookup"]')).toHaveAttribute(
    "data-status",
    "succeeded",
    { timeout: 15_000 }
  );
  await expect(page.getByTestId("step-name")).toHaveValue("lookup", { timeout: 10_000 });
  await expect.poll(() => editorValue(page), { timeout: 10_000 }).toContain("ok:");
});

test("ignores a stale save-step response after switching workflows", async ({ page, request }) => {
  const demoView = await (await request.get("/api/workflows/ui-demo")).json();
  const staleSave = {
    ...demoView,
    steps: demoView.steps.map((step: any) =>
      step.name === "echo" ? { ...step, code: `${step.code}\n// stale save` } : step
    ),
  };

  await openBuilder(page, "ui-demo");
  await appendEditorCode(page, "\n// stale save");
  await expect(page.getByTestId("step-dirty")).toBeVisible();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let seenResolve!: () => void;
  const seen = new Promise<void>((resolve) => {
    seenResolve = resolve;
  });
  let fulfilledResolve!: () => void;
  const fulfilled = new Promise<void>((resolve) => {
    fulfilledResolve = resolve;
  });
  const savePattern = "**/api/workflows/ui-demo/steps/echo";
  await page.route(savePattern, async (route) => {
    if (route.request().method() !== "PUT") {
      await route.fallback();
      return;
    }
    seenResolve();
    await gate;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(staleSave) });
    fulfilledResolve();
  });
  const responseReceived = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/workflows/ui-demo/steps/echo") &&
      response.request().method() === "PUT"
  );

  await page.getByTestId("save-step").click();
  await seen;
  await page.evaluate(() => {
    location.hash = "#/workflows/ui-code";
  });
  const leaveConfirm = page.getByTestId("confirm-dialog");
  await expect(leaveConfirm).toBeVisible();
  await leaveConfirm.locator("#dlg-foot button").last().click();
  await expect(page.getByTestId("builder")).toBeVisible();
  await expect(page.getByTestId("codefirst-badge")).toBeVisible();
  await expect(page.getByTestId("step-name")).toBeDisabled();
  await expect(page.getByTestId("step-name")).not.toHaveValue("echo");

  release();
  await responseReceived;
  await fulfilled;
  await page.waitForTimeout(150);

  await expect(page.locator("#toast")).not.toContainText("Step saved");
  await expect(page.getByTestId("codefirst-badge")).toBeVisible();
  await expect(page.getByTestId("step-name")).toBeDisabled();
  await expect(page.getByTestId("step-name")).not.toHaveValue("echo");
  expect(await editorValue(page)).not.toContain("stale save");
  await page.unroute(savePattern);
});

test("ignores a stale run response after switching workflows", async ({ page }) => {
  await openBuilder(page, "ui-demo");
  await expect(page.getByTestId("builder")).toBeVisible();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let seenResolve!: () => void;
  const seen = new Promise<void>((resolve) => {
    seenResolve = resolve;
  });
  let fulfilledResolve!: () => void;
  const fulfilled = new Promise<void>((resolve) => {
    fulfilledResolve = resolve;
  });
  const runPattern = "**/api/workflows/ui-demo/run";
  await page.route(runPattern, async (route) => {
    if (route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    seenResolve();
    await gate;
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({ runId: "run_stale", status: "queued" }),
    });
    fulfilledResolve();
  });
  const responseReceived = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/workflows/ui-demo/run") &&
      response.request().method() === "POST"
  );

  await page.getByTestId("run-workflow").click();
  await seen;
  await page.evaluate(() => {
    location.hash = "#/workflows/ui-code";
  });
  await expect(page.getByTestId("builder")).toBeVisible();
  await expect(page.getByTestId("codefirst-badge")).toBeVisible();

  release();
  await responseReceived;
  await fulfilled;
  await page.waitForTimeout(150);

  await expect(page.locator("#toast")).not.toContainText("Run started");
  await expect(page.getByTestId("execution-drawer")).not.toHaveClass(/open/);
  await expect(page.getByTestId("codefirst-badge")).toBeVisible();
  await expect(page.getByTestId("step-name")).toBeDisabled();
  await expect(page.getByTestId("step-name")).not.toHaveValue("echo");
  await page.unroute(runPattern);
});
