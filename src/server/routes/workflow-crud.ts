import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Event, Trigger, WorkflowStepDef } from "../../sdk/types.ts";
import { exportBundle } from "../../runtime/bundle.ts";
import { convertPipedreamWorkflow, isPipedreamWorkflow } from "../../runtime/pipedream-import.ts";
import { pickWorkflowMeta } from "../../runtime/store/types.ts";
import { forgetQueue, newEventId } from "../../runtime/dispatch.ts";
import { importWorkflowModule, loadWorkflows } from "../../runtime/registry.ts";
import { readSteps, toSeedStepInputs, workflowSourceFor } from "../../runtime/steps.ts";
import { workflowsDir } from "../../runtime/paths.ts";
import { renameWorkflowWebhookTriggers } from "../../runtime/webhooks.ts";
import {
  assertNoRouteConflicts,
  defaultStepCode,
  optionalErrorWebhook,
  optionalNumber,
  validateTriggers,
  type RouteRequest,
} from "../context.ts";
import { errorMessage, idempotencyKey, readJson, sendJson, type Router } from "../router.ts";
import { importBundleData, type BundleImportSummary } from "./workflow-bundle.ts";

export function registerWorkflowCrudRoutes(router: Router<RouteRequest>): void {
  // Bundle routes come first so "bundle" is not captured as a workflow ID.
  router.get("/api/workflows/bundle", "/api/workflows/bundle", ({ res, url, ctx }) => {
    const rawNames = url.searchParams.get("names");
    const names = rawNames
      ? rawNames
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean)
      : undefined;
    const includeStores = ["1", "true", "yes"].includes(
      (url.searchParams.get("includeStores") ?? "").toLowerCase()
    );
    try {
      sendJson(res, 200, exportBundle(ctx.runtime, { names, includeStores }));
    } catch (err) {
      sendJson(res, 404, { error: errorMessage(err) });
    }
  });

  router.post("/api/workflows/bundle/import", "/api/workflows/bundle/import", async ({ req, res, ctx }) => {
    const body = await readJson(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(res, 400, { error: "body is required" });
      return;
    }
    const record = body as Record<string, unknown>;
    const rawBundle =
      record.bundle && typeof record.bundle === "object" && !Array.isArray(record.bundle)
        ? (record.bundle as Record<string, unknown>)
        : record;
    const conflictRaw = record.onConflict ?? rawBundle.onConflict ?? "skip";
    if (conflictRaw !== "skip" && conflictRaw !== "overwrite" && conflictRaw !== "error") {
      sendJson(res, 400, { error: "onConflict must be skip, overwrite or error" });
      return;
    }
    let summary: BundleImportSummary;
    try {
      summary = importBundleData(ctx.runtime, rawBundle, conflictRaw);
    } catch (err) {
      const message = errorMessage(err);
      sendJson(res, /already exists/.test(message) ? 409 : 400, { error: `import failed: ${message}` });
      return;
    }
    try {
      await ctx.reload();
    } catch (err) {
      sendJson(res, 500, { error: `bundle imported but reload failed: ${errorMessage(err)}` });
      return;
    }
    sendJson(res, 200, { ok: true, ...summary });
  });

  router.get("/api/workflows", "/api/workflows", ({ res, ctx }) => {
    sendJson(res, 200, ctx.runtime.workflows.map((workflow) => ctx.describe(workflow)));
  });

  router.post("/api/workflows", "/api/workflows", async ({ req, res, ctx }) => {
    const body = await readJson(req);
    const { store } = ctx.runtime;
    const rawName = typeof body?.name === "string" ? body.name.trim() : "";
    const rawDisplayName = typeof body?.displayName === "string" ? body.displayName.trim() : "";
    const rawCategory = typeof body?.category === "string" ? body.category.trim() : "";
    let name = rawName;
    let displayName: string | null = rawDisplayName || null;

    if (!name && displayName) {
      name = `wf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    } else if (name && !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
      // Allow creating workflows directly with Chinese / spaces / Unicode names:
      // keep the user's text as displayName and generate a safe unique slug ID.
      if (!displayName) displayName = name;
      const slugBase = name
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32);
      name = slugBase && /^[a-z0-9]/.test(slugBase)
        ? slugBase
        : `wf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      let candidate = name;
      let suffix = 2;
      while (ctx.findWorkflow(candidate) || store.getWorkflowMeta(candidate)) {
        candidate = `${name}-${suffix}`;
        suffix += 1;
      }
      name = candidate;
    }

    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
      sendJson(res, 400, { error: "workflow name is required" });
      return;
    }
    if (ctx.findWorkflow(name) || store.getWorkflowMeta(name)) {
      sendJson(res, 409, { error: `workflow "${name}" already exists` });
      return;
    }
    const template = typeof body?.template === "string" ? body.template : "blank";
    const triggers: Trigger[] =
      template === "webhook"
        ? [{ type: "webhook", path: `/hooks/${name}`, method: "POST" }]
        : template === "cron"
          ? [{ type: "cron", schedule: "0 8 * * *" }]
          : [{ type: "manual" }];
    const description = typeof body?.description === "string" ? body.description : null;

    try {
      assertNoRouteConflicts(ctx.runtime, name, triggers);
      store.transaction(() => {
        store.upsertWorkflowMeta({
          workflow: name,
          displayName,
          category: rawCategory || null,
          description: description || null,
          triggers,
          enabled: typeof body?.enabled === "boolean" ? body.enabled : true,
        });
        store.replaceWorkflowSteps(name, [
          {
            name: "step_1",
            kind: "code",
            language: "node",
            code: defaultStepCode(),
          },
        ]);
        store.markWorkflowSeeded(name, false);
      });
      try {
        await ctx.reload();
      } catch (reloadErr) {
        store.deleteWorkflowData(name, { keepDismissed: false });
        throw new Error(`workflow could not be loaded: ${errorMessage(reloadErr)}`);
      }
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
      return;
    }
    const created = ctx.findWorkflow(name);
    sendJson(res, 200, created ? ctx.describe(created) : { name });
  });

  router.post("/api/workflows/import", "/api/workflows/import", async ({ req, res, ctx }) => {
    const body = await readJson(req);
    const { store } = ctx.runtime;
    if (!body) {
      sendJson(res, 400, { error: "body is required" });
      return;
    }

    // Auto-detect Pipedream exported workflow JSON (e.g. workflow.json/2026.01).
    if (isPipedreamWorkflow(body)) {
      try {
        const existingNames = new Set<string>([
          ...ctx.runtime.workflows.map((wf) => wf.name),
          ...store.listWorkflows().map((meta) => meta.workflow),
        ]);
        const converted = convertPipedreamWorkflow(body as Record<string, unknown>, {
          existingNames,
          filename: typeof body.filename === "string" ? basename(body.filename) : undefined,
        });
        const wf = converted.workflow;
        const triggers = validateTriggers(wf.triggers);
        assertNoRouteConflicts(ctx.runtime, wf.name, triggers);
        const steps = toSeedStepInputs(wf.steps);
        store.transaction(() => {
          store.upsertWorkflowMeta({
            workflow: wf.name,
            ...pickWorkflowMeta({
              displayName: wf.displayName,
              category: wf.category,
              description: wf.description,
              triggers,
              timeoutMs: wf.timeoutMs,
              retries: wf.retries,
              syncResponse: wf.syncResponse,
              muteAlerts: wf.muteAlerts,
              source: null,
            }),
            enabled: wf.enabled,
          });
          store.replaceWorkflowSteps(wf.name, steps);
          store.markWorkflowSeeded(wf.name, false);
        });
        await ctx.reload();
        sendJson(res, 200, {
          ok: true,
          name: wf.name,
          importedFrom: "pipedream",
          warnings: converted.warnings,
        });
      } catch (err) {
        sendJson(res, 400, { error: `pipedream import failed: ${errorMessage(err)}` });
      }
      return;
    }

    // Support direct JSON workflow import as well as .ts source text.
    if (typeof body.name === "string" && Array.isArray(body.steps)) {
      const name = body.name.trim();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
        sendJson(res, 400, { error: "invalid workflow name" });
        return;
      }
      if (ctx.findWorkflow(name) || store.getWorkflowMeta(name)) {
        sendJson(res, 409, { error: `workflow "${name}" already exists` });
        return;
      }
      try {
        const triggers = body.triggers ? validateTriggers(body.triggers) : [{ type: "manual" } satisfies Trigger];
        assertNoRouteConflicts(ctx.runtime, name, triggers);
        const steps = toSeedStepInputs(body.steps as WorkflowStepDef[]);
        if (steps.length === 0) throw new Error("at least one step is required");
        store.transaction(() => {
          store.upsertWorkflowMeta({
            workflow: name,
            ...pickWorkflowMeta({
              displayName:
                typeof body.displayName === "string" ? body.displayName.trim() || null : null,
              category: typeof body.category === "string" ? body.category.trim() || null : null,
              description: typeof body.description === "string" ? body.description : null,
              triggers,
              timeoutMs: optionalNumber(body.timeoutMs, "timeoutMs"),
              retries: optionalNumber(body.retries, "retries"),
              concurrency: optionalNumber(body.concurrency, "concurrency"),
              maxQueue: optionalNumber(body.maxQueue, "maxQueue"),
              syncResponse: typeof body.syncResponse === "boolean" ? body.syncResponse : null,
              muteAlerts: typeof body.muteAlerts === "boolean" ? body.muteAlerts : undefined,
              errorWebhook: optionalErrorWebhook(body.errorWebhook),
              source: null,
            }),
            enabled: typeof body.enabled === "boolean" ? body.enabled : true,
          });
          store.replaceWorkflowSteps(name, steps);
          store.markWorkflowSeeded(name, false);
        });
        await ctx.reload();
        sendJson(res, 200, { ok: true, name });
      } catch (err) {
        sendJson(res, 400, { error: `import failed: ${errorMessage(err)}` });
      }
      return;
    }

    const filename = typeof body.filename === "string" ? basename(body.filename) : "";
    const content = typeof body.content === "string" ? body.content : "";
    if (!filename.endsWith(".ts") || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*\.ts$/.test(filename)) {
      sendJson(res, 400, { error: "filename must be a workflow name ending in .ts" });
      return;
    }
    if (!content.trim()) {
      sendJson(res, 400, { error: "file is empty" });
      return;
    }

    const tempPath = join(tmpdir(), `flowkit-import-${randomUUID()}.ts`);
    writeFileSync(tempPath, content, "utf8");
    try {
      const imported = await importWorkflowModule(tempPath);
      if (!imported.declarative || !imported.steps || imported.steps.length === 0) {
        sendJson(res, 409, { error: "imported workflow must declare steps[]" });
        return;
      }
      if (ctx.findWorkflow(imported.name) || store.getWorkflowMeta(imported.name)) {
        sendJson(res, 409, { error: `workflow "${imported.name}" already exists` });
        return;
      }
      const triggers = validateTriggers(imported.triggers);
      assertNoRouteConflicts(ctx.runtime, imported.name, triggers);
      store.transaction(() => {
        store.upsertWorkflowMeta({
          workflow: imported.name,
          ...pickWorkflowMeta({
            displayName: imported.displayName ?? null,
            category: imported.category ?? null,
            description: imported.description ?? null,
            triggers,
            timeoutMs: imported.timeoutMs ?? null,
            retries: imported.retries ?? null,
            concurrency: imported.concurrency ?? null,
            maxQueue: imported.maxQueue ?? null,
            syncResponse: imported.syncResponse ?? null,
            muteAlerts: imported.muteAlerts === true,
            errorWebhook: optionalErrorWebhook(imported.errorWebhook),
            source: null,
          }),
          enabled: imported.enabled !== false,
        });
        store.replaceWorkflowSteps(imported.name, toSeedStepInputs(imported.steps!));
        store.markWorkflowSeeded(imported.name, false);
      });
      await ctx.reload();
      sendJson(res, 200, { ok: true, filename, name: imported.name });
    } catch (err) {
      sendJson(res, 400, { error: `import failed: ${errorMessage(err)}` });
    } finally {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    }
  });

  router.get("/api/workflows/{name}", /^\/api\/workflows\/([^/]+)$/, ({ res, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    sendJson(res, 200, ctx.describe(workflow));
  });

  router.patch("/api/workflows/{name}", /^\/api\/workflows\/([^/]+)$/, async ({ req, res, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    const body = await readJson(req);
    if (!body) {
      sendJson(res, 400, { error: "body is required" });
      return;
    }
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      sendJson(res, 400, { error: "enabled must be a boolean" });
      return;
    }
    if (body.muteAlerts !== undefined && typeof body.muteAlerts !== "boolean") {
      sendJson(res, 400, { error: "muteAlerts must be a boolean" });
      return;
    }
    try {
      let triggers: Trigger[] | undefined;
      if (body.triggers !== undefined) {
        triggers = validateTriggers(body.triggers);
        assertNoRouteConflicts(ctx.runtime, workflow.name, triggers);
      }
      const errorWebhook = optionalErrorWebhook(body.errorWebhook);
      ctx.runtime.store.upsertWorkflowMeta({
        workflow: workflow.name,
        displayName:
          body.displayName === null
            ? null
            : typeof body.displayName === "string"
              ? body.displayName.trim() || null
              : undefined,
        category:
          body.category === null
            ? null
            : typeof body.category === "string"
              ? body.category.trim() || null
              : undefined,
        description:
          body.description === null
            ? null
            : typeof body.description === "string"
              ? body.description
              : undefined,
        triggers,
        timeoutMs: optionalNumber(body.timeoutMs, "timeoutMs"),
        retries: optionalNumber(body.retries, "retries"),
        concurrency: optionalNumber(body.concurrency, "concurrency"),
        maxQueue: optionalNumber(body.maxQueue, "maxQueue"),
        syncResponse:
          body.syncResponse === null || typeof body.syncResponse === "boolean"
            ? (body.syncResponse as boolean | null)
            : undefined,
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
        muteAlerts: typeof body.muteAlerts === "boolean" ? body.muteAlerts : undefined,
        errorWebhook,
      });
      ctx.applyWorkflowEdits(workflow);
      await ctx.reload();
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
      return;
    }
    const fresh = ctx.findWorkflow(name) ?? workflow;
    sendJson(res, 200, ctx.describe(fresh));
  });

  router.delete("/api/workflows/{name}", /^\/api\/workflows\/([^/]+)$/, async ({ res, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    const { store } = ctx.runtime;
    store.deleteWorkflowData(workflow.name, { keepDismissed: true });
    forgetQueue(workflow.name);
    await ctx.reload();
    sendJson(res, 200, { ok: true });
  });

  router.post("/api/workflows/{name}/rename", /^\/api\/workflows\/([^/]+)\/rename$/, async ({ req, res, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    if (!workflow.declarative) {
      sendJson(res, 409, { error: "only declarative workflows can be renamed" });
      return;
    }
    const body = await readJson(req);
    const rawNewName =
      typeof body?.newName === "string"
        ? body.newName
        : typeof body?.name === "string"
          ? body.name
          : "";
    const newName = rawNewName.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(newName)) {
      sendJson(res, 400, { error: "new name must be letters, digits, dashes or underscores" });
      return;
    }
    if (newName === name) {
      sendJson(res, 400, { error: "new name must differ from the current name" });
      return;
    }
    const { store } = ctx.runtime;
    if (ctx.findWorkflow(newName) || store.getWorkflowMeta(newName)) {
      sendJson(res, 409, { error: `workflow "${newName}" already exists` });
      return;
    }

    let nextTriggers: Trigger[];
    try {
      nextTriggers =
        body?.triggers !== undefined
          ? validateTriggers(body.triggers)
          : renameWorkflowWebhookTriggers(workflow.triggers ?? [], name, newName);
    } catch (err) {
      sendJson(res, 400, { error: `rename failed: ${errorMessage(err)}` });
      return;
    }
    try {
      assertNoRouteConflicts(ctx.runtime, name, nextTriggers);
      store.renameWorkflow(name, newName, nextTriggers);
    } catch (err) {
      sendJson(res, 409, { error: errorMessage(err) });
      return;
    }

    forgetQueue(name);
    try {
      await ctx.reload();
    } catch (err) {
      sendJson(res, 500, {
        error: `workflow was renamed but could not be reloaded: ${errorMessage(err)}`,
      });
      return;
    }
    const renamed = ctx.findWorkflow(newName);
    sendJson(res, 200, renamed ? ctx.describe(renamed) : { ok: true, name: newName });
  });

  router.get("/api/workflows/{name}/export", /^\/api\/workflows\/([^/]+)\/export$/, ({ res, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    const source = workflowSourceFor(workflow, workflow.name, readSteps(ctx.runtime.store, workflow.name));
    res.writeHead(200, {
      "content-type": "text/typescript; charset=utf-8",
      "content-disposition": `attachment; filename="${workflow.name}.ts"`,
      "cache-control": "no-store",
    });
    res.end(source);
  });

  router.post("/api/workflows/{name}/duplicate", /^\/api\/workflows\/([^/]+)\/duplicate$/, async ({ req, res, ctx }, [sourceName]) => {
    const workflow = ctx.requireWorkflow(res, sourceName);
    if (!workflow) return;
    const body = await readJson(req);
    const { store } = ctx.runtime;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
      sendJson(res, 400, { error: "name must be letters, digits, dashes or underscores" });
      return;
    }
    if (ctx.findWorkflow(name) || store.getWorkflowMeta(name)) {
      sendJson(res, 409, { error: `workflow "${name}" already exists` });
      return;
    }

    let hookIdx = 0;
    const nextTriggers = workflow.triggers.map((trigger) => {
      if (trigger.type !== "webhook") return { ...trigger };
      const suffix = hookIdx === 0 ? "" : `-${hookIdx}`;
      hookIdx += 1;
      return { ...trigger, path: `/hooks/${name}${suffix}` };
    });
    const steps = toSeedStepInputs(readSteps(store, workflow.name));
    try {
      assertNoRouteConflicts(ctx.runtime, name, nextTriggers);
      store.transaction(() => {
        store.upsertWorkflowMeta({
          workflow: name,
          ...pickWorkflowMeta({
            displayName: workflow.displayName ?? null,
            category: workflow.category ?? null,
            description: workflow.description ?? null,
            triggers: nextTriggers,
            timeoutMs: workflow.timeoutMs ?? null,
            retries: workflow.retries ?? null,
            concurrency: workflow.concurrency ?? null,
            maxQueue: workflow.maxQueue ?? null,
            syncResponse: workflow.syncResponse ?? null,
            muteAlerts: workflow.muteAlerts === true,
            errorWebhook: workflow.errorWebhook ?? null,
            source: null,
          }),
          enabled: workflow.enabled !== false,
        });
        store.replaceWorkflowSteps(name, steps);
        store.markWorkflowSeeded(name, false);
      });
      try {
        await ctx.reload();
      } catch (reloadErr) {
        store.deleteWorkflowData(name, { keepDismissed: false });
        throw new Error(`workflow could not be loaded: ${errorMessage(reloadErr)}`);
      }
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
      return;
    }
    const created = ctx.findWorkflow(name);
    sendJson(res, 200, created ? ctx.describe(created) : { name });
  });

  router.post("/api/workflows/{name}/sync", /^\/api\/workflows\/([^/]+)\/sync$/, async ({ res, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    if (!workflow.declarative) {
      sendJson(res, 409, { error: "only declarative workflows can be re-synced from their file" });
      return;
    }
    const disk = await loadWorkflows(workflowsDir());
    const fromDisk = disk.find((candidate) => candidate.name === workflow.name && candidate.declarative);
    if (!fromDisk) {
      sendJson(res, 404, { error: "no declarative workflow file on disk declares this workflow" });
      return;
    }
    const { store } = ctx.runtime;
    store.transaction(() => {
      store.upsertWorkflowMeta({
        workflow: fromDisk.name,
        ...pickWorkflowMeta({
          displayName: fromDisk.displayName,
          category: fromDisk.category,
          description: fromDisk.description ?? null,
          triggers: fromDisk.triggers,
          timeoutMs: fromDisk.timeoutMs ?? null,
          retries: fromDisk.retries ?? null,
          concurrency: fromDisk.concurrency ?? null,
          maxQueue: fromDisk.maxQueue ?? null,
          syncResponse: fromDisk.syncResponse ?? null,
          muteAlerts: typeof fromDisk.muteAlerts === "boolean" ? fromDisk.muteAlerts : undefined,
          errorWebhook:
            typeof fromDisk.errorWebhook === "string" && fromDisk.errorWebhook.trim()
              ? fromDisk.errorWebhook.trim()
              : undefined,
          source: fromDisk.source ?? null,
        }),
        enabled: fromDisk.enabled !== false,
      });
      store.replaceWorkflowSteps(fromDisk.name, toSeedStepInputs(fromDisk.steps ?? []));
      store.markWorkflowSeeded(fromDisk.name, false);
    });
    await ctx.reload();
    const fresh = ctx.findWorkflow(workflow.name);
    sendJson(res, 200, ctx.describe(fresh ?? workflow));
  });


  const handleRunOrTrigger = async (
    { req, res, ctx }: RouteRequest,
    name: string,
    action: "run" | "trigger"
  ): Promise<void> => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    const body = await readJson(req);
    const { store } = ctx.runtime;
    const key = idempotencyKey(req.headers, body);
    if (key) {
      const existing = store.getIdempotentRun(workflow.name, key);
      if (existing) {
        sendJson(res, 202, { runId: existing, deduplicated: true });
        return;
      }
    }
    const hasPayload =
      body !== null && typeof body === "object" && !Array.isArray(body) && "payload" in body;
    let payload: unknown = hasPayload ? (body as Record<string, unknown>).payload : {};
    if (action === "trigger") {
      payload =
        payload !== null && typeof payload === "object" && !Array.isArray(payload)
          ? { ...(payload as object), manualTrigger: true }
          : { manualTrigger: true };
    }
    const event: Event = {
      id: newEventId(),
      type: "manual",
      at: new Date().toISOString(),
      payload,
      headers: {},
      query: {},
    };
    const queued = ctx.enqueueRun(res, workflow, event);
    if (!queued) return;
    queued.done.catch(() => undefined);
    if (key) store.saveIdempotency(workflow.name, key, queued.runId);
    sendJson(res, 202, { runId: queued.runId, manualTrigger: action === "trigger" });
  };

  router.post("/api/workflows/{name}/run", /^\/api\/workflows\/([^/]+)\/run$/, (reqCtx, [name]) =>
    handleRunOrTrigger(reqCtx, name, "run")
  );

  // Backwards-compatible alias for automation scripts.
  router.post("/api/workflows/{name}/trigger", /^\/api\/workflows\/([^/]+)\/trigger$/, (reqCtx, [name]) =>
    handleRunOrTrigger(reqCtx, name, "trigger")
  );

}
