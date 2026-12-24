import { createServer } from "node:http";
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
  await page.goto("/#/workflows");
  await page.getByTestId("new-workflow").click();
  await expect(page.getByTestId("new-workflow-dialog")).toBeVisible();
  await page.locator("#dlg-foot button", { hasText: /cancel|取消/i }).click();
  await expect(page.getByTestId("new-workflow-dialog")).toBeHidden();
  await page.getByTestId("new-workflow").click();
  await expect(page.getByTestId("new-workflow-dialog")).toBeVisible();
  await page.getByTestId("new-workflow-name").fill("ui-created");
  await page.getByTestId("new-wf-template").selectOption("blank");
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

test("shows the HTTP step method and URL in the builder rail", async ({ page, request }) => {
  const imported = await request.post("/api/workflows/import", {
    data: {
      name: "ui-http-step",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "call_api",
          kind: "http",
          code: JSON.stringify({
            method: "POST",
            url: "https://example.com/api/items",
            headers: {},
            body: "",
          }),
        },
      ],
    },
  });
  expect(imported.status()).toBe(200);
  try {
    await openBuilder(page, "ui-http-step");
    const node = page.locator('[data-testid="step-node"][data-step="call_api"]');
    await expect(node).toBeVisible();
    await expect(node.locator(".fkb-step-sub")).toHaveText("HTTP · POST https://example.com/api/items");
  } finally {
    await request.delete("/api/workflows/ui-http-step");
  }
});

test("creates a workflow from a built-in template with all steps stored", async ({
  page,
  request,
}) => {
  await page.goto("/#/workflows");
  await page.getByTestId("new-workflow").click();
  await expect(page.getByTestId("new-workflow-dialog")).toBeVisible();
  await expect(page.getByTestId("new-wf-template")).toHaveValue("blank");
  await page.getByTestId("new-wf-template").selectOption("cron-monitor");
  await expect(page.locator("#nw-template-desc")).toContainText("Hourly cron");
  await page.getByTestId("new-workflow-name").fill("ui-template-cron");
  await page.getByTestId("create-workflow-submit").click();

  await expect(page).toHaveURL(/#\/workflows\/ui-template-cron$/);
  await expect(page.getByTestId("builder")).toBeVisible();
  await expect(page.getByTestId("step-node")).toHaveCount(4);

  const detail = await request.get("/api/workflows/ui-template-cron");
  expect(detail.status()).toBe(200);
  const workflow = await detail.json();
  expect(workflow.triggers[0].type).toBe("cron");
  expect(workflow.steps.map((step: any) => `${step.name}:${step.kind}`)).toEqual([
    "fetch_items:http",
    "dedupe:code",
    "has_new:filter",
    "notify:http",
  ]);
  await request.delete("/api/workflows/ui-template-cron");
});

test("sends a test alert from Settings and shows the result", async ({ page }) => {
  const received: any[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      try {
        received.push(JSON.parse(raw));
      } catch {
        received.push(raw);
      }
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("webhook test server did not bind");
  try {
    await page.goto("/#/settings");
    await expect(page.getByTestId("settings-test-webhook")).toBeVisible();
    await page
      .getByTestId("settings-error-webhook")
      .fill(`http://127.0.0.1:${address.port}/hook`);
    await page.getByTestId("settings-test-webhook").click();
    await expect(page.locator("#toast")).toContainText("Test alert sent (HTTP 204)");
    await expect.poll(() => received.length).toBe(1);
    expect(String(received[0].text)).toContain("[flowkit] test alert");

    await page.getByTestId("settings-error-webhook").fill("ftp://invalid.example.com/hook");
    await page.getByTestId("settings-test-webhook").click();
    await expect(page.locator("#toast")).toContainText("Test alert failed");
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("links parent and child runs triggered by $.emit in both directions", async ({
  page,
  request,
}) => {
  const suffix = Date.now().toString(36);
  const eventName = `ui_chain_${suffix}`;
  const parentName = `ui-chain-parent-${suffix}`;
  const childName = `ui-chain-child-${suffix}`;
  const child = await request.post("/api/workflows/import", {
    data: {
      name: childName,
      displayName: "Chain Child",
      triggers: [{ type: "event", name: eventName }],
      steps: [
        {
          name: "capture",
          language: "node",
          code: "export default defineComponent({ async run({ steps }) { return { got: steps.trigger.event }; } });",
        },
      ],
    },
  });
  expect(child.status()).toBe(200);
  const parent = await request.post("/api/workflows/import", {
    data: {
      name: parentName,
      displayName: "Chain Parent",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "emit",
          language: "node",
          code: `export default defineComponent({ async run({ $ }) { const ids = $.emit(${JSON.stringify(eventName)}, { value: 42 }); return { ids }; } });`,
        },
      ],
    },
  });
  expect(parent.status()).toBe(200);
  try {
    const runRes = await request.post(`/api/workflows/${parentName}/run`, { data: {} });
    expect(runRes.status()).toBe(202);
    const { runId: parentRunId } = await runRes.json();

    await expect
      .poll(
        async () => {
          const detail = await (await request.get(`/api/runs/${parentRunId}`)).json();
          const childRun = detail.childRuns?.[0];
          if (!childRun) return "";
          const childDetail = await (await request.get(`/api/runs/${childRun.id}`)).json();
          return `${detail.run.status}:${childRun.status}:${childDetail.parentRun?.id ?? ""}`;
        },
        { timeout: 15_000 }
      )
      .toBe(`succeeded:succeeded:${parentRunId}`);
    const detail = await (await request.get(`/api/runs/${parentRunId}`)).json();
    const childRunId = detail.childRuns[0].id as string;

    await page.goto(`/#/runs/${encodeURIComponent(parentRunId)}`);
    await expect(page.getByTestId("run-relations")).toBeVisible();
    const childLink = page.getByTestId("run-child-link");
    await expect(childLink).toBeVisible();
    await expect(childLink).toContainText("Chain Child");
    await expect(childLink).toContainText("Succeeded");
    await expect(childLink).toHaveAttribute("href", `#/runs/${childRunId}`);

    await childLink.click();
    await expect(page).toHaveURL(new RegExp(`#/runs/${childRunId}$`));
    const parentLink = page.getByTestId("run-parent-link");
    await expect(parentLink).toBeVisible();
    await expect(parentLink).toContainText("Chain Parent");
    await expect(parentLink).toContainText("Succeeded");
    await expect(parentLink).toHaveAttribute("href", `#/runs/${parentRunId}`);

    await parentLink.click();
    await expect(page).toHaveURL(new RegExp(`#/runs/${parentRunId}$`));
    await expect(page.getByTestId("run-child-link")).toBeVisible();
  } finally {
    await request.delete(`/api/workflows/${parentName}`);
    await request.delete(`/api/workflows/${childName}`);
  }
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

  await expect(page.getByTestId("delete-version-1")).toBeDisabled();
  await page.getByTestId("delete-version-3").click();
  const deleteConfirm = page.getByTestId("confirm-dialog");
  await expect(deleteConfirm).toBeVisible();
  await deleteConfirm.locator("#dlg-foot button.danger").click();
  await expect(page.locator("#toast")).toContainText("Snapshot v3 deleted");
  await expect(page.locator('[data-testid="version-row"][data-version="3"]')).toHaveCount(0);
  await expect(page.getByTestId("version-row")).toHaveCount(2);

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
  await row.getByTestId("cron-preset-select").selectOption("0 9 * * 1-5");
  await expect(row.locator('[data-f="schedule"]')).toHaveValue("0 9 * * 1-5");
  await row.getByTestId("cron-timezone-select").selectOption("Asia/Shanghai");
  await row.locator('[data-f="schedule"]').fill("*/15 * * * *");
  await expect(row.getByTestId("cron-preset-select")).toHaveValue("*/15 * * * *");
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

test("builder topbar overflow menu renders above the main content unclipped", async ({ page }) => {
  await openBuilder(page, "ui-demo");
  await page.getByTestId("builder-overflow").click();

  const menu = page.locator("#fkb-overflow-menu");
  await expect(menu).toHaveClass(/open/);
  await expect(menu).toBeVisible();

  const topbarBox = await page.locator(".topbar.fkb-topbar-host").boundingBox();
  const deleteItem = page.getByTestId("delete-workflow");
  await expect(deleteItem).toBeVisible();
  const itemBox = await deleteItem.boundingBox();
  expect(topbarBox).not.toBeNull();
  expect(itemBox).not.toBeNull();
  expect(itemBox!.y + itemBox!.height).toBeGreaterThan(topbarBox!.y + topbarBox!.height);

  const hit = await page.evaluate(
    ({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return el?.closest?.('[data-testid="delete-workflow"]')?.getAttribute("data-testid") ?? null;
    },
    { x: itemBox!.x + itemBox!.width / 2, y: itemBox!.y + itemBox!.height / 2 }
  );
  expect(hit).toBe("delete-workflow");
});

test("workflows list supports grid/list toggle, per-workflow run history, and card deletion", async ({
  page,
}) => {
  await page.goto("/#/workflows");
  await expect(page.getByTestId("workflow-card").first()).toBeVisible();

  // Switch to list view and verify persistence across reload
  await page.getByTestId("view-list").click();
  await expect(page.getByTestId("workflow-table")).toBeVisible();
  await expect(page.getByTestId("workflow-row").first()).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("workflow-table")).toBeVisible();

  // Jump from workflow row History button to pre-filtered Runs page
  const demoRow = page.locator('[data-testid="workflow-row"][data-workflow="ui-demo"]');
  await demoRow.getByTestId("workflow-runs-card").click();
  await expect(page).toHaveURL(/#\/runs\?workflow=ui-demo$/);
  await expect(page.getByTestId("runs-workflow-filter")).toHaveValue("ui-demo");

  // Open Builder drawer History tab for ui-demo
  await openBuilder(page, "ui-demo");
  await page.getByTestId("drawer-tab-history").click();
  await expect(page.getByTestId("execution-drawer")).toHaveClass(/open/);
  await expect(page.getByTestId("builder-history-list")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("builder-history-row").first()).toBeVisible();
  await expect(page.getByTestId("history-view-all")).toHaveAttribute(
    "href",
    "#/runs?workflow=ui-demo"
  );

  // Switch back to card view and delete ui-created directly from its card
  await page.goto("/#/workflows");
  await page.getByTestId("view-grid").click();
  const createdCard = page.locator('[data-testid="workflow-card"][data-workflow="ui-created"]');
  await expect(createdCard).toBeVisible();
  await createdCard.hover();
  await createdCard.getByTestId("delete-workflow-card").click();
  await page.locator("#dlg-foot button.danger").click();
  await expect(createdCard).toHaveCount(0);
});

test("supports Chinese workflow names, categories, and visible env variables", async ({
  page,
  request,
}) => {
  await page.goto("/#/workflows");
  await page.getByTestId("new-workflow").click();
  await page.getByTestId("new-workflow-name").fill("每日汇报");
  await page.getByTestId("new-workflow-category").fill("运营");
  await page.getByTestId("create-workflow-submit").click();

  await expect(page).toHaveURL(/#\/workflows\/wf-/);
  await expect(page.locator(".fkb-wf-name")).toHaveText("每日汇报");

  await page.goto("/#/workflows");
  const filter = page.getByTestId("workflow-category-filter");
  await expect(filter).toBeVisible();
  await filter.selectOption("运营");
  await expect(page.getByTestId("workflow-card")).toHaveCount(1);
  await expect(page.getByTestId("workflow-card")).toContainText("每日汇报");
  await expect(page.getByTestId("workflow-category")).toHaveText("运营");

  // Clean up filter
  await filter.selectOption("");

  // Add a visible env variable in Secrets page and verify value is returned & displayed
  await page.goto("/#/secrets");
  await page.getByTestId("add-secret").click();
  await page.getByTestId("secret-name").fill("PUBLIC_ENDPOINT");
  await page.getByTestId("secret-mode").selectOption("env");
  await expect(page.getByTestId("secret-value")).toHaveAttribute("type", "text");
  await page.getByTestId("secret-value").fill("https://example.com/api");
  await page.getByTestId("save-secret").click();

  const envRow = page.locator('[data-testid="secret-row"][data-secret-name="PUBLIC_ENDPOINT"]');
  await expect(envRow).toHaveAttribute("data-secret-mode", "env");
  await expect(envRow.getByTestId("secret-plain-value")).toHaveText("https://example.com/api");

  // Verify API omits value for secret entries and returns value for env entries
  const listRes = await request.get("/api/secrets");
  expect(listRes.status()).toBe(200);
  const items = (await listRes.json()) as Array<{
    name: string;
    isSecret: boolean;
    value?: string;
  }>;
  const secretEntry = items.find((item) => item.name === "UI_TOKEN");
  const envEntry = items.find((item) => item.name === "PUBLIC_ENDPOINT");
  expect(secretEntry?.isSecret).toBe(true);
  expect(secretEntry?.value).toBeUndefined();
  expect(envEntry?.isSecret).toBe(false);
  expect(envEntry?.value).toBe("https://example.com/api");
});

test("renames a workflow from settings, clears drafts, and navigates to the new ID", async ({
  page,
  request,
}) => {
  const imported = await request.post("/api/workflows/import", {
    data: {
      name: "ui-rename-src",
      triggers: [
        { type: "manual" },
        { type: "webhook", path: "/hooks/ui-rename-src", method: "POST" },
      ],
      steps: [{ name: "echo", language: "bash", code: "echo rename ui" }],
    },
  });
  expect(imported.status()).toBe(200);
  const patched = await request.patch("/api/workflows/ui-rename-src", {
    data: { displayName: "改名演示" },
  });
  expect(patched.status()).toBe(200);
  const taken = await request.post("/api/workflows/import", {
    data: {
      name: "ui-rename-taken",
      triggers: [{ type: "manual" }],
      steps: [{ name: "one", language: "bash", code: "echo taken" }],
    },
  });
  expect(taken.status()).toBe(200);
  try {
    await openBuilder(page, "ui-rename-src");
    const marker = "// draft cleared on rename";
    await appendEditorCode(page, `\n${marker}`);
    await expect(page.getByTestId("step-dirty")).toBeVisible();

    await page.getByTestId("builder-overflow").click();
    await page.getByTestId("workflow-settings").click();
    const dialog = page.getByTestId("workflow-settings-dialog");
    await expect(dialog).toBeVisible();
    const nameInput = page.getByTestId("settings-workflow-name");
    await expect(nameInput).toBeEditable();
    await expect(nameInput).toHaveValue("ui-rename-src");
    await expect(page.getByTestId("settings-rename-hint")).toContainText("/hooks/<old>");
    await expect(page.getByTestId("settings-rename-hint")).toContainText("Data Store");

    // A conflicting ID still persists the other metadata fields and keeps the dialog open.
    await nameInput.fill("ui-rename-taken");
    await page.getByTestId("settings-display-name").fill("冲突保存演示");
    await page.locator("#fkb-ws-description").fill("partial save description");
    await page.getByTestId("workflow-settings-save").click();
    await expect(page.locator("#toast")).toContainText("already exists");
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/#\/workflows\/ui-rename-src$/);
    const partialRes = await request.get("/api/workflows/ui-rename-src");
    expect(partialRes.status()).toBe(200);
    const partial = (await partialRes.json()) as { displayName?: string; description?: string };
    expect(partial.displayName).toBe("冲突保存演示");
    expect(partial.description).toBe("partial save description");

    await nameInput.fill("ui-rename-final");
    await page.getByTestId("settings-display-name").fill("改名后的工作流");
    await page.getByTestId("workflow-settings-save").click();

    await expect(page).toHaveURL(/#\/workflows\/ui-rename-final$/);
    await expect(page.getByTestId("builder")).toBeVisible();
    await expect(page.locator(".fkb-wf-name")).toHaveText("改名后的工作流");
    await expect(page.locator("#toast")).toContainText("Workflow ID updated");
    await expect(page.getByTestId("step-dirty")).toBeHidden();
    await expect.poll(() => editorValue(page)).not.toContain(marker);

    expect((await request.get("/api/workflows/ui-rename-src")).status()).toBe(404);
    const viewRes = await request.get("/api/workflows/ui-rename-final");
    expect(viewRes.status()).toBe(200);
    const view = (await viewRes.json()) as {
      triggers?: Array<{ type?: string; path?: string }>;
    };
    expect(
      view.triggers?.some(
        (trigger) => trigger.type === "webhook" && trigger.path === "/hooks/ui-rename-final"
      )
    ).toBe(true);
    expect((await request.post("/hooks/ui-rename-src", { data: { stale: true } })).status()).toBe(404);
    expect((await request.post("/hooks/ui-rename-final", { data: { renamed: true } })).status()).toBe(202);
  } finally {
    await request.delete("/api/workflows/ui-rename-final");
    await request.delete("/api/workflows/ui-rename-src");
    await request.delete("/api/workflows/ui-rename-taken");
  }
});

test("runs and events show workflow displayName with the ID as secondary text", async ({
  page,
  request,
}) => {
  const imported = await request.post("/api/workflows/import", {
    data: {
      name: "ui-zh-run",
      triggers: [
        { type: "manual" },
        { type: "webhook", path: "/hooks/ui-zh-run", method: "POST" },
      ],
      steps: [{ name: "echo", language: "bash", code: "echo zh" }],
    },
  });
  expect(imported.status()).toBe(200);
  const patched = await request.patch("/api/workflows/ui-zh-run", {
    data: { displayName: "中文运行演示" },
  });
  expect(patched.status()).toBe(200);
  try {
    const hookRes = await request.post("/hooks/ui-zh-run", { data: { hello: "zh" } });
    expect(hookRes.status()).toBe(202);
    const { runId } = (await hookRes.json()) as { runId: string };
    await expect
      .poll(
        async () => {
          const res = await request.get(`/api/runs/${runId}`);
          return (await res.json()).run?.status;
        },
        { timeout: 15_000 }
      )
      .toBe("succeeded");

    await page.goto("/#/runs?workflow=ui-zh-run");
    const runRow = page.locator(`[data-testid="run-row"][data-run="${runId}"]`);
    await expect(runRow).toBeVisible();
    const runLink = runRow.locator('a[data-run-workflow="ui-zh-run"]');
    await expect(runLink).toContainText("中文运行演示");
    await expect(runLink.locator(".workflow-label")).toHaveAttribute("title", "ui-zh-run");
    await expect(runRow.getByTestId("run-workflow-id")).toHaveText("ui-zh-run");
    const runsFilter = page.getByTestId("runs-workflow-filter");
    await expect(runsFilter).toHaveValue("ui-zh-run");
    await expect(runsFilter.locator("option:checked")).toHaveText("中文运行演示");
    await expect(runsFilter.locator('option[value="ui-zh-run"]')).toHaveAttribute("title", "ui-zh-run");

    await runRow.locator("td").first().click();
    await expect(page).toHaveURL(new RegExp(`#/runs/${runId}$`));
    const detailLink = page.getByTestId("run-workflow-link");
    await expect(detailLink).toHaveText("中文运行演示");
    await expect(detailLink).toHaveAttribute("title", "ui-zh-run");
    await expect(page.getByTestId("run-workflow-id")).toHaveText("ui-zh-run");

    await page.goto("/#/events");
    const eventsFilter = page.getByTestId("events-workflow-filter");
    const zhOption = eventsFilter.locator('option[value="ui-zh-run"]');
    await expect(zhOption).toHaveText("中文运行演示");
    await expect(zhOption).toHaveAttribute("title", "ui-zh-run");
    await eventsFilter.selectOption("ui-zh-run");
    const eventRow = page.getByTestId("event-row").first();
    await expect(eventRow).toBeVisible();
    await expect(eventRow.locator(".workflow-label")).toHaveText("中文运行演示");
    await expect(eventRow.locator(".workflow-label")).toHaveAttribute("title", "ui-zh-run");
    await expect(eventRow.getByTestId("event-workflow-id")).toHaveText("ui-zh-run");
    await expect(page.getByTestId("events-workflow-filter")).toHaveValue("ui-zh-run");
    await expect(page.getByTestId("events-workflow-filter").locator("option:checked")).toHaveText(
      "中文运行演示"
    );

    await eventRow.locator("td").first().click();
    const eventDialog = page.getByTestId("event-detail-dialog");
    await expect(eventDialog).toBeVisible();
    const eventWorkflow = eventDialog.getByTestId("event-detail-workflow");
    await expect(eventWorkflow).toHaveText("中文运行演示");
    await expect(eventWorkflow).toHaveAttribute("title", "ui-zh-run");
    await expect(eventDialog.getByTestId("event-detail-workflow-id")).toHaveText("ui-zh-run");
    await eventDialog.locator("#dlg-foot button", { hasText: /close/i }).click();
  } finally {
    await request.delete("/api/workflows/ui-zh-run");
  }
});

test("mobile layout keeps tools, scrollable filters, collapsible rail, and capped drawer", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/runs?workflow=ui-demo");
  await expect(page.getByTestId("runs-workflow-filter")).toBeVisible();

  for (const testId of ["lang-zh", "theme-toggle", "nav-runs", "runs-filter-all"]) {
    const box = await page.getByTestId(testId).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height).toBeGreaterThanOrEqual(35.5);
  }
  const langBox = await page.getByTestId("lang-zh").boundingBox();
  const themeBox = await page.getByTestId("theme-toggle").boundingBox();
  expect(langBox!.width).toBeGreaterThanOrEqual(35.5);
  expect(themeBox!.width).toBeGreaterThanOrEqual(35.5);

  const layout = await page.evaluate(() => {
    const topbar = document.querySelector(".topbar");
    const filter = document.querySelector(".filter-bar");
    return {
      noOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
      topbarWrap: topbar ? getComputedStyle(topbar).flexWrap : null,
      filterOverflow: filter ? getComputedStyle(filter).overflowX : null,
      filterScrolls: filter ? filter.scrollWidth > filter.clientWidth : false,
    };
  });
  expect(layout.noOverflow).toBe(true);
  expect(layout.topbarWrap).toBe("wrap");
  expect(layout.filterOverflow).toBe("auto");
  expect(layout.filterScrolls).toBe(true);

  await page.getByTestId("lang-zh").click();
  await expect(page.locator("html")).toHaveAttribute("data-lang", "zh");
  await page.getByTestId("lang-en").click();
  await expect(page.locator("html")).toHaveAttribute("data-lang", "en");
  await page.getByTestId("theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByTestId("theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await openBuilder(page, "ui-demo");
  const rail = page.locator("#fkb-rail");
  const railToggle = page.getByTestId("rail-toggle");
  await expect(railToggle).toBeVisible();
  await expect(page.getByTestId("rail-toggle-summary")).toContainText(/Steps \(\d+\)/);
  await expect(rail).not.toHaveClass(/expanded/);
  await expect(page.locator("#fkb-rail-scroll")).toBeHidden();
  await expect(page.locator(".fkb-lang-select")).toBeVisible();
  const langSelectBox = await page.locator(".fkb-lang-select").boundingBox();
  expect(langSelectBox!.height).toBeGreaterThanOrEqual(35.5);

  await railToggle.click();
  await expect(rail).toHaveClass(/expanded/);
  await expect(railToggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#fkb-rail-scroll")).toBeVisible();
  await expect(page.getByTestId("step-node").first()).toBeVisible();
  const railStepBox = await page.getByTestId("step-node").first().boundingBox();
  expect(railStepBox!.height).toBeGreaterThanOrEqual(39.5);

  await page.getByTestId("trigger-card").click();
  await expect(page.getByTestId("trigger-editor")).toBeVisible();
  await expect(page.locator(".fkb-hook-row").first()).toBeVisible();
  const copyBox = await page.getByTestId("copy-webhook-url").first().boundingBox();
  expect(copyBox!.width).toBeGreaterThanOrEqual(35.5);
  expect(copyBox!.height).toBeGreaterThanOrEqual(35.5);

  await page.getByTestId("drawer-tab-test").click();
  const drawer = page.getByTestId("execution-drawer");
  await expect(drawer).toHaveClass(/open/);
  const maxDrawerHeight = 844 * 0.65 + 2;
  expect((await drawer.boundingBox())!.height).toBeLessThanOrEqual(maxDrawerHeight);
  const resizer = page.getByTestId("drawer-resizer");
  const resizerBox = await resizer.boundingBox();
  await page.mouse.move(resizerBox!.x + resizerBox!.width / 2, resizerBox!.y + resizerBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(resizerBox!.x + resizerBox!.width / 2, 10, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () => (await drawer.boundingBox())?.height ?? 0)
    .toBeLessThanOrEqual(maxDrawerHeight);
  expect((await drawer.boundingBox())!.height).toBeLessThanOrEqual(maxDrawerHeight);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(
    true
  );

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/#/workflows");
  await page.getByTestId("view-list").click();
  await expect(page.getByTestId("workflow-table").first()).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  ).toBe(true);

  await page.goto("/#/secrets");
  await expect(page.locator(".secrets-table")).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  ).toBe(true);
});

test("mobile add-step menu stays visible with a single step on a narrow screen", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const imported = await request.post("/api/workflows/import", {
    data: {
      name: "ui-mobile-add",
      triggers: [{ type: "manual" }],
      steps: [{ name: "echo", language: "bash", code: "echo add" }],
    },
  });
  expect(imported.status()).toBe(200);
  try {
    await openBuilder(page, "ui-mobile-add");
    await page.getByTestId("rail-toggle").click();
    await expect(page.locator("#fkb-rail")).toHaveClass(/expanded/);
    await page.getByTestId("add-step").click();
    const menu = page.locator("#fkb-add-menu");
    await expect(menu).toHaveClass(/open/);
    await expect(page.getByTestId("add-step-node")).toBeVisible();

    const bounds = await page.evaluate(() => {
      const scroll = document.querySelector("#fkb-rail-scroll");
      const menuEl = document.querySelector("#fkb-add-menu");
      if (!scroll || !menuEl) return null;
      const scrollRect = scroll.getBoundingClientRect();
      const menuRect = menuEl.getBoundingClientRect();
      return {
        scrollTop: scrollRect.top,
        scrollBottom: scrollRect.bottom,
        menuTop: menuRect.top,
        menuBottom: menuRect.bottom,
      };
    });
    expect(bounds).not.toBeNull();
    expect(bounds!.menuTop).toBeGreaterThanOrEqual(bounds!.scrollTop - 1);
    expect(bounds!.menuBottom).toBeLessThanOrEqual(bounds!.scrollBottom + 1);

    await page.getByTestId("add-step-node").click();
    await expect(page.getByTestId("step-node")).toHaveCount(2);
  } finally {
    await request.delete("/api/workflows/ui-mobile-add");
  }
});

test("dashboard is the default home with KPIs, SVG trend, window switch, failed filter and mobile layout", async ({
  page,
  request,
}) => {
  const imported = await request.post("/api/workflows/import", {
    data: {
      name: "ui-dash-fail",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "boom",
          language: "node",
          code: "export default defineComponent({ async run() { throw new Error('dashboard failure fixture'); } });",
        },
      ],
    },
  });
  expect(imported.status()).toBe(200);
  try {
    const started = await request.post("/api/workflows/ui-dash-fail/run", { data: { payload: {} } });
    expect(started.status()).toBe(202);
    const runId = (await started.json()).runId as string;
    await expect
      .poll(async () => (await (await request.get(`/api/runs/${runId}`)).json()).run?.status, {
        timeout: 15_000,
      })
      .toBe("failed");

    await page.goto("/");
    await expect(page.getByTestId("dashboard-view")).toBeVisible();
    await expect(page.getByTestId("nav-dashboard")).toHaveClass(/active/);
    await expect(page.getByTestId("dashboard-kpi-workflows")).toBeVisible();
    await expect(page.getByTestId("dashboard-kpi-runs")).toBeVisible();
    await expect(page.getByTestId("dashboard-kpi-failures")).toContainText(/failed/i);
    await expect(page.getByTestId("dashboard-kpi-queue")).toBeVisible();
    await expect(page.getByTestId("dashboard-trend-svg")).toBeVisible();
    await expect(page.getByTestId("dashboard-trend-bar")).toHaveCount(7);
    await expect(
      page.locator('[data-testid="dashboard-unhealthy-row"][data-workflow="ui-dash-fail"]')
    ).toContainText(/dashboard failure fixture/);
    await expect(page.getByTestId("dashboard-recent-failure").first()).toContainText(
      /dashboard failure fixture/
    );

    await page.getByTestId("dashboard-days-1").click();
    await expect(page.getByTestId("dashboard-view")).toHaveAttribute("data-days", "1");
    await expect(page.getByTestId("dashboard-trend-bar")).toHaveCount(1);
    await page.getByTestId("dashboard-days-14").click();
    await expect(page.getByTestId("dashboard-view")).toHaveAttribute("data-days", "14");
    await expect(page.getByTestId("dashboard-trend-bar")).toHaveCount(14);
    await page.getByTestId("dashboard-days-7").click();
    await expect(page.getByTestId("dashboard-view")).toHaveAttribute("data-days", "7");

    await page.goto("/#/dashboard");
    await expect(page.getByTestId("dashboard-view")).toBeVisible();

    // Workflows page shows the 7-day failure badge and the failed-only filter.
    await page.getByTestId("nav-workflows").click();
    await expect(page).toHaveURL(/#\/workflows$/);
    const failCard = page.locator('[data-testid="workflow-card"][data-workflow="ui-dash-fail"]');
    await expect(failCard.getByTestId("workflow-failures")).toBeVisible();
    await page.getByTestId("filter-failed-workflows").click();
    await expect(failCard).toBeVisible();
    await expect(page.locator('[data-testid="workflow-card"][data-workflow="ui-demo"]')).toHaveCount(0);
    await page.getByTestId("filter-failed-workflows").click();
    await expect(page.locator('[data-testid="workflow-card"][data-workflow="ui-demo"]')).toBeVisible();

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/");
    await expect(page.getByTestId("dashboard-view")).toBeVisible();
    await expect(page.getByTestId("dashboard-trend-svg")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(
      true
    );
  } finally {
    await request.delete("/api/workflows/ui-dash-fail");
  }
});

test("secrets page shows usage tags and warns before deleting a referenced secret", async ({
  page,
  request,
}) => {
  const usedSecret = await request.put("/api/secrets", {
    data: { name: "USAGE_UI_TOKEN", value: "usage-ui-secret-value", isSecret: true },
  });
  expect(usedSecret.status()).toBe(200);
  const unusedSecret = await request.put("/api/secrets", {
    data: { name: "UNUSED_UI_KEY", value: "unused-ui-secret-value", isSecret: true },
  });
  expect(unusedSecret.status()).toBe(200);
  const imported = await request.post("/api/workflows/import", {
    data: {
      name: "ui-secret-usage",
      displayName: "Secret Usage Fixture",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "use",
          language: "node",
          code: 'export default defineComponent({ async run({ $ }) { return { token: $.secret("USAGE_UI_TOKEN") }; } });',
        },
      ],
    },
  });
  expect(imported.status()).toBe(200);
  try {
    await page.goto("/#/secrets");
    const row = page.locator('[data-testid="secret-row"][data-secret-name="USAGE_UI_TOKEN"]');
    await expect(row).toBeVisible();
    const link = row.getByTestId("secret-usage-link");
    await expect(link).toHaveText("Secret Usage Fixture");
    await expect(link).toHaveAttribute("href", "#/workflows/ui-secret-usage");
    await expect(page.locator("body")).not.toContainText("usage-ui-secret-value");

    const unusedRow = page.locator('[data-testid="secret-row"][data-secret-name="UNUSED_UI_KEY"]');
    await expect(unusedRow.getByTestId("secret-usage-none")).toBeVisible();

    await row.locator("[data-secret-delete]").click();
    await expect(page.getByTestId("confirm-dialog")).toContainText("Secret Usage Fixture");
    await page.locator("#dlg-foot button", { hasText: /cancel|取消/i }).click();
  } finally {
    await request.delete("/api/workflows/ui-secret-usage");
    await request.delete("/api/secrets/USAGE_UI_TOKEN");
    await request.delete("/api/secrets/UNUSED_UI_KEY");
  }
});
