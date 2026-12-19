import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Event, Trigger, Workflow, WorkflowStepDef } from "../../sdk/types.ts";
import { forgetQueue, newEventId } from "../../runtime/dispatch.ts";
import { importWorkflowModule, loadWorkflows } from "../../runtime/registry.ts";
import { execute } from "../../runtime/runner.ts";
import { readSteps, toSeedStepInputs, workflowSourceFor } from "../../runtime/steps.ts";
import { workflowsDir } from "../../runtime/paths.ts";
import { renameWorkflowWebhookTriggers } from "../../runtime/webhooks.ts";
import {
  createSnapshot,
  deleteSnapshot,
  diffWorkflow,
  rollbackWorkflow,
  VersionError,
} from "../../runtime/versions.ts";
import {
  assertNoRouteConflicts,
  defaultStepCode,
  optionalNumber,
  stepInput,
  validateStepName,
  validateTriggers,
  type RouteRequest,
} from "../context.ts";
import { errorMessage, idempotencyKey, readJson, sendJson, type Router } from "../router.ts";

function rejectCodeFirst(res: Parameters<typeof sendJson>[0], workflow: Workflow): boolean {
  if (workflow.declarative) return false;
  sendJson(res, 409, {
    error:
      "this workflow is code-first (defined by a local .ts file); edit its file directly, or declare steps[] to edit it here",
  });
  return true;
}

function versionErrorStatus(err: unknown): number {
  return err instanceof VersionError ? err.status : 500;
}

export function registerWorkflowRoutes(router: Router<RouteRequest>): void {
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
            description: typeof body.description === "string" ? body.description : null,
            triggers,
            timeoutMs: optionalNumber(body.timeoutMs, "timeoutMs"),
            concurrency: optionalNumber(body.concurrency, "concurrency"),
            maxQueue: optionalNumber(body.maxQueue, "maxQueue"),
            syncResponse: typeof body.syncResponse === "boolean" ? body.syncResponse : null,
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
          description: imported.description ?? null,
          triggers,
          timeoutMs: imported.timeoutMs ?? null,
          concurrency: imported.concurrency ?? null,
          maxQueue: imported.maxQueue ?? null,
          syncResponse: imported.syncResponse ?? null,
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
    try {
      let triggers: Trigger[] | undefined;
      if (body.triggers !== undefined) {
        triggers = validateTriggers(body.triggers);
        assertNoRouteConflicts(ctx.runtime, workflow.name, triggers);
      }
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
          description: workflow.description ?? null,
          triggers: nextTriggers,
          timeoutMs: workflow.timeoutMs ?? null,
          concurrency: workflow.concurrency ?? null,
          maxQueue: workflow.maxQueue ?? null,
          syncResponse: workflow.syncResponse ?? null,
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
        description: fromDisk.description ?? null,
        triggers: fromDisk.triggers,
        timeoutMs: fromDisk.timeoutMs ?? null,
        concurrency: fromDisk.concurrency ?? null,
        maxQueue: fromDisk.maxQueue ?? null,
        syncResponse: fromDisk.syncResponse ?? null,
        enabled: fromDisk.enabled !== false,
        source: fromDisk.source ?? null,
      });
      store.replaceWorkflowSteps(fromDisk.name, toSeedStepInputs(fromDisk.steps ?? []));
      store.markWorkflowSeeded(fromDisk.name, false);
    });
    await ctx.reload();
    const fresh = ctx.findWorkflow(workflow.name);
    sendJson(res, 200, ctx.describe(fresh ?? workflow));
  });

  router.post("/api/workflows/{name}/versions", /^\/api\/workflows\/([^/]+)\/versions$/, async ({ req, res, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    try {
      const body = await readJson(req);
      const note = typeof body?.note === "string" ? body.note : undefined;
      const version = createSnapshot(ctx.runtime, workflow.name, { note, actor: ctx.actor });
      await ctx.reload();
      const fresh = ctx.findWorkflow(workflow.name) ?? workflow;
      sendJson(res, 200, { version, view: ctx.describe(fresh) });
    } catch (err) {
      sendJson(res, versionErrorStatus(err), { error: errorMessage(err) });
    }
  });

  router.get("/api/workflows/{name}/versions", /^\/api\/workflows\/([^/]+)\/versions$/, ({ res, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    const { store } = ctx.runtime;
    sendJson(res, 200, {
      activeVersion: store.getWorkflowMeta(name)?.activeVersion ?? null,
      versions: store.listVersions(name),
    });
  });

  router.delete(
    "/api/workflows/{name}/versions/{version}",
    /^\/api\/workflows\/([^/]+)\/versions\/([^/]+)$/,
    ({ res, ctx }, [name, rawVersion]) => {
      const workflow = ctx.requireWorkflow(res, name);
      if (!workflow) return;
      const version = Number(rawVersion);
      if (!Number.isInteger(version) || version < 1) {
        sendJson(res, 400, { error: "version must be a positive integer" });
        return;
      }
      try {
        const result = deleteSnapshot(ctx.runtime, name, version);
        sendJson(res, 200, {
          ok: true,
          version: result.version,
          activeVersion: result.activeVersion,
          view: ctx.describe(workflow),
        });
      } catch (err) {
        sendJson(res, versionErrorStatus(err), { error: errorMessage(err) });
      }
    }
  );

  router.get("/api/workflows/{name}/diff", /^\/api\/workflows\/([^/]+)\/diff$/, ({ res, url, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    const rawVersion = url.searchParams.get("version");
    let targetVersion: number | undefined;
    if (rawVersion !== null && rawVersion !== "") {
      const parsed = Number(rawVersion);
      if (!Number.isInteger(parsed) || parsed < 1) {
        sendJson(res, 400, { error: "version must be a positive integer" });
        return;
      }
      targetVersion = parsed;
    }
    try {
      sendJson(res, 200, diffWorkflow(ctx.runtime, name, targetVersion));
    } catch (err) {
      sendJson(res, versionErrorStatus(err), { error: errorMessage(err) });
    }
  });

  router.post("/api/workflows/{name}/rollback", /^\/api\/workflows\/([^/]+)\/rollback$/, async ({ req, res, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    const body = await readJson(req);
    const version = Number(body?.version);
    if (!Number.isInteger(version) || version < 1) {
      sendJson(res, 400, { error: "version must be a positive integer" });
      return;
    }
    try {
      const result = rollbackWorkflow(ctx.runtime, name, version, { actor: ctx.actor });
      await ctx.reload();
      const fresh = ctx.findWorkflow(name) ?? workflow;
      sendJson(res, 200, {
        version: result.version,
        backupVersion: result.backupVersion,
        view: ctx.describe(fresh),
      });
    } catch (err) {
      sendJson(res, versionErrorStatus(err), { error: errorMessage(err) });
    }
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
    const event: Event = {
      id: newEventId(),
      type: "manual",
      at: new Date().toISOString(),
      payload: {
        ...(body?.payload && typeof body.payload === "object" ? (body.payload as object) : {}),
        ...(action === "trigger" ? { manualTrigger: true } : {}),
      },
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

  router.post("/api/workflows/{name}/steps/{step}/test", /^\/api\/workflows\/([^/]+)\/steps\/([^/]+)\/test$/, async ({ req, res, ctx }, [name, stepName]) => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    if (rejectCodeFirst(res, workflow)) return;
    const def = workflow.steps?.find((step) => step.name === stepName);
    if (!def) {
      sendJson(res, 404, { error: `workflow "${workflow.name}" has no step "${stepName}"` });
      return;
    }
    const body = await readJson(req);
    const overrides = body ? stepInput(body) : {};
    const kind = overrides.kind ?? def.kind ?? "code";
    const testDef: WorkflowStepDef = {
      ...def,
      kind,
      code: overrides.code ?? def.code,
      language: (overrides.language ?? def.language ?? "node") as WorkflowStepDef["language"],
      delayMs: overrides.delayMs === null || overrides.delayMs === undefined ? def.delayMs : overrides.delayMs,
      packages: overrides.packages === undefined ? def.packages : overrides.packages ?? undefined,
      env: overrides.env === undefined ? def.env : overrides.env ?? undefined,
      retries:
        overrides.retries === null || overrides.retries === undefined ? def.retries : overrides.retries,
      timeoutMs:
        overrides.timeoutMs === null || overrides.timeoutMs === undefined
          ? def.timeoutMs
          : overrides.timeoutMs,
      condition: overrides.condition === undefined ? def.condition : overrides.condition ?? undefined,
      continueOnError:
        overrides.continueOnError === undefined ? def.continueOnError : overrides.continueOnError,
    };
    const seed =
      body?.steps && typeof body.steps === "object"
        ? { ...(body.steps as Record<string, unknown>) }
        : {};
    delete seed[stepName];
    const event: Event = {
      id: newEventId("evt_test"),
      type: "manual",
      at: new Date().toISOString(),
      payload: body?.event ?? { manual: true },
      headers: {},
      query: {},
    };
    const synthetic: Workflow = {
      ...workflow,
      triggers: [{ type: "manual" }],
      run: async ({ step }) => {
        if (testDef.kind === "delay") {
          await step.delay(testDef.name, testDef.delayMs ?? 0, { condition: testDef.condition });
        } else if (testDef.kind === "http") {
          await step.http(testDef.name, testDef.code ?? "", {
            retries: testDef.retries,
            timeoutMs: testDef.timeoutMs,
            condition: testDef.condition,
            continueOnError: testDef.continueOnError,
          });
        } else {
          await step.code({ ...testDef, language: testDef.language ?? "node" });
        }
      },
    };
    const result = await execute(ctx.runtime.store, synthetic, event, {
      seedSteps: seed,
      emit: ctx.emitter,
      dryRun: true,
    });
    const detail = ctx.runtime.store.getRun(result.id);
    sendJson(res, 200, {
      runId: result.id,
      status: result.status,
      error: result.error ?? null,
      durationMs: result.durationMs,
      exports: result.exports,
      logs: detail?.logs ?? [],
    });
  });

  router.post("/api/workflows/{name}/steps/{step}/move", /^\/api\/workflows\/([^/]+)\/steps\/([^/]+)\/move$/, async ({ req, res, ctx }, [wfName, stepName]) => {
    const workflow = ctx.requireWorkflow(res, wfName);
    if (!workflow) return;
    if (rejectCodeFirst(res, workflow)) return;
    const body = await readJson(req);
    const { store } = ctx.runtime;
    const rows = store.listWorkflowSteps(workflow.name);
    const current = rows.findIndex((row) => row.name === stepName);
    if (current === -1) {
      sendJson(res, 404, { error: `step "${stepName}" not found` });
      return;
    }
    let target: number;
    if (body?.toIndex !== undefined) {
      target = Number(body.toIndex);
      if (!Number.isFinite(target)) {
        sendJson(res, 400, { error: "toIndex must be a number" });
        return;
      }
    } else {
      target = current + (body?.direction === "up" ? -1 : 1);
    }
    store.moveWorkflowStep(workflow.name, stepName, target);
    await ctx.reload();
    const fresh = ctx.findWorkflow(workflow.name) ?? workflow;
    sendJson(res, 200, ctx.describe(fresh));
  });

  router.post("/api/workflows/{name}/steps/{step}/duplicate", /^\/api\/workflows\/([^/]+)\/steps\/([^/]+)\/duplicate$/, async ({ req, res, ctx }, [wfName, stepName]) => {
    const workflow = ctx.requireWorkflow(res, wfName);
    if (!workflow) return;
    if (rejectCodeFirst(res, workflow)) return;
    const { store } = ctx.runtime;
    const rows = store.listWorkflowSteps(workflow.name);
    const index = rows.findIndex((row) => row.name === stepName);
    if (index === -1) {
      sendJson(res, 404, { error: `step "${stepName}" not found` });
      return;
    }
    const row = rows[index];
    const body = await readJson(req);
    let nextName = typeof body?.name === "string" ? body.name : `${stepName}_copy`;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(nextName)) {
      sendJson(res, 400, { error: "invalid step name" });
      return;
    }
    let suffix = 2;
    while (rows.some((candidate) => candidate.name === nextName)) {
      nextName = `${stepName}_copy${suffix}`;
      suffix += 1;
    }
    const stored = readSteps(store, workflow.name)[index];
    store.addWorkflowStep({
      workflow: workflow.name,
      name: nextName,
      kind: stored?.kind ?? "code",
      language: row.language,
      code: row.code,
      delayMs: row.delay_ms,
      packages: stored?.packages ?? null,
      env: stored?.env ?? null,
      position: index + 1,
      retries: row.retries,
      timeoutMs: row.timeout_ms,
      condition: row.condition,
      continueOnError: Boolean(row.continue_on_error),
    });
    await ctx.reload();
    const fresh = ctx.findWorkflow(workflow.name) ?? workflow;
    sendJson(res, 200, ctx.describe(fresh));
  });

  router.put("/api/workflows/{name}/steps/{step}", /^\/api\/workflows\/([^/]+)\/steps\/([^/]+)$/, async ({ req, res, ctx }, [wfName, stepName]) => {
    const workflow = ctx.requireWorkflow(res, wfName);
    if (!workflow) return;
    if (rejectCodeFirst(res, workflow)) return;
    const existing = workflow.steps?.find((step) => step.name === stepName);
    if (!existing) {
      sendJson(res, 404, { error: `workflow "${workflow.name}" has no step "${stepName}"` });
      return;
    }
    const body = await readJson(req);
    if (!body) {
      sendJson(res, 400, { error: "body is required" });
      return;
    }
    try {
      const nextName = body.name === undefined ? undefined : validateStepName(body.name);
      if (
        nextName &&
        workflow.steps?.some((step) => step.name === nextName && step.name !== stepName)
      ) {
        throw new Error(`step "${nextName}" already exists`);
      }
      const parsed = stepInput(body);
      if ((parsed.kind ?? existing.kind) === "delay") {
        const delayMs = parsed.delayMs === undefined ? existing.delayMs : parsed.delayMs;
        if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs < 0) {
          throw new Error("delayMs must be a non-negative number");
        }
      }
      ctx.runtime.store.updateWorkflowStep({
        workflow: workflow.name,
        name: stepName,
        newName: nextName,
        ...parsed,
      });
      await ctx.reload();
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
      return;
    }
    const fresh = ctx.findWorkflow(workflow.name) ?? workflow;
    sendJson(res, 200, ctx.describe(fresh));
  });

  router.delete("/api/workflows/{name}/steps/{step}", /^\/api\/workflows\/([^/]+)\/steps\/([^/]+)$/, async ({ res, ctx }, [wfName, stepName]) => {
    const workflow = ctx.requireWorkflow(res, wfName);
    if (!workflow) return;
    if (rejectCodeFirst(res, workflow)) return;
    if (!workflow.steps?.some((step) => step.name === stepName)) {
      sendJson(res, 404, { error: `workflow "${workflow.name}" has no step "${stepName}"` });
      return;
    }
    if (workflow.steps.length <= 1) {
      sendJson(res, 400, { error: "a workflow needs at least one step" });
      return;
    }
    ctx.runtime.store.deleteWorkflowStep(workflow.name, stepName);
    await ctx.reload();
    const fresh = ctx.findWorkflow(workflow.name) ?? workflow;
    sendJson(res, 200, ctx.describe(fresh));
  });

  router.post("/api/workflows/{name}/steps", /^\/api\/workflows\/([^/]+)\/steps$/, async ({ req, res, ctx }, [wfName]) => {
    const workflow = ctx.requireWorkflow(res, wfName);
    if (!workflow) return;
    if (rejectCodeFirst(res, workflow)) return;
    const body = await readJson(req);
    const { store } = ctx.runtime;
    try {
      const name = validateStepName(body?.name);
      if (workflow.steps?.some((step) => step.name === name)) {
        throw new Error(`step "${name}" already exists`);
      }
      const rows = store.listWorkflowSteps(workflow.name);
      let position = rows.length;
      if (body?.after !== undefined) {
        if (typeof body.after !== "string") throw new Error("after must be a step name");
        const index = rows.findIndex((row) => row.name === body.after);
        if (index === -1) throw new Error(`step "${body.after}" not found`);
        position = index + 1;
      } else if (body?.position !== undefined) {
        position = Number(body.position);
        if (!Number.isFinite(position)) throw new Error("position must be a number");
      }
      const input = stepInput(body ?? {});
      const kind = input.kind ?? "code";
      if (kind === "delay" && (input.delayMs === null || input.delayMs === undefined)) {
        throw new Error("delayMs is required for delay steps");
      }
      store.addWorkflowStep({
        workflow: workflow.name,
        name,
        kind,
        language: kind === "delay" || kind === "http" ? "" : input.language ?? "node",
        code:
          kind === "delay"
            ? ""
            : kind === "http"
              ? input.code ?? JSON.stringify({ method: "GET", url: "https://httpbin.org/get", headers: {}, body: "" }, null, 2)
              : input.code ?? defaultStepCode(),
        delayMs: kind === "delay" ? input.delayMs ?? 0 : null,
        packages: input.packages,
        env: input.env,
        position,
        retries: input.retries,
        timeoutMs: input.timeoutMs,
        condition: input.condition,
        continueOnError: input.continueOnError,
      });
      await ctx.reload();
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
      return;
    }
    const fresh = ctx.findWorkflow(workflow.name) ?? workflow;
    sendJson(res, 200, ctx.describe(fresh));
  });
}
