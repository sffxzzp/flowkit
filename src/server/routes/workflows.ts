import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Event, Trigger, Workflow, WorkflowStepDef } from "../../sdk/types.ts";
import { forgetQueue, newEventId } from "../../runtime/dispatch.ts";
import {
  deployWorkflow,
  diffWorkflow,
  PublishError,
  rollbackWorkflow,
} from "../../runtime/publish.ts";
import { importWorkflowModule, loadWorkflows } from "../../runtime/registry.ts";
import { execute } from "../../runtime/runner.ts";
import {
  applySteps,
  readSteps,
  toSeedStepInputs,
  workflowSourceFor,
} from "../../runtime/steps.ts";
import { workflowsDir } from "../../runtime/paths.ts";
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

export function registerWorkflowRoutes(router: Router<RouteRequest>): void {
  router.get("/api/workflows", "/api/workflows", ({ res, env, ctx }) => {
    sendJson(res, 200, env.workflows.map((workflow) => ctx.describe(env, workflow)));
  });

  router.post("/api/workflows", "/api/workflows", async ({ req, res, env, ctx }) => {
    if (!ctx.requireEditable(res, env)) return;
    const body = await readJson(req);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
      sendJson(res, 400, { error: "name must be letters, digits, dashes or underscores" });
      return;
    }
    if (ctx.findWorkflow(env, name) || env.store.getWorkflowMeta(name)) {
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
      assertNoRouteConflicts(env, name, triggers);
      env.store.transaction(() => {
        env.store.upsertWorkflowMeta({
          workflow: name,
          description: description || null,
          triggers,
        });
        env.store.replaceWorkflowSteps(name, [
          {
            name: "step_1",
            kind: "code",
            language: "node",
            code: defaultStepCode(),
          },
        ]);
        env.store.markWorkflowSeeded(name, false);
      });
      try {
        await ctx.reload("development");
      } catch (reloadErr) {
        env.store.deleteWorkflowData(name, { keepDismissed: false });
        throw new Error(`workflow could not be loaded: ${errorMessage(reloadErr)}`);
      }
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
      return;
    }
    const created = ctx.findWorkflow(ctx.envs.development, name);
    sendJson(res, 200, created ? ctx.describe(ctx.envs.development, created) : { name });
  });

  router.post("/api/workflows/import", "/api/workflows/import", async ({ req, res, env, ctx }) => {
    if (!ctx.requireEditable(res, env)) return;
    const body = await readJson(req);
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
      if (ctx.findWorkflow(env, name) || env.store.getWorkflowMeta(name)) {
        sendJson(res, 409, { error: `workflow "${name}" already exists` });
        return;
      }
      try {
        const triggers = body.triggers ? validateTriggers(body.triggers) : [{ type: "manual" } satisfies Trigger];
        assertNoRouteConflicts(env, name, triggers);
        const steps = toSeedStepInputs(body.steps as WorkflowStepDef[]);
        if (steps.length === 0) throw new Error("at least one step is required");
        env.store.transaction(() => {
          env.store.upsertWorkflowMeta({
            workflow: name,
            description: typeof body.description === "string" ? body.description : null,
            triggers,
            timeoutMs: optionalNumber(body.timeoutMs, "timeoutMs"),
            concurrency: optionalNumber(body.concurrency, "concurrency"),
            maxQueue: optionalNumber(body.maxQueue, "maxQueue"),
            syncResponse: typeof body.syncResponse === "boolean" ? body.syncResponse : null,
          });
          env.store.replaceWorkflowSteps(name, steps);
          env.store.markWorkflowSeeded(name, false);
        });
        await ctx.reload("development");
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
      if (ctx.findWorkflow(env, imported.name) || env.store.getWorkflowMeta(imported.name)) {
        sendJson(res, 409, { error: `workflow "${imported.name}" already exists` });
        return;
      }
      const triggers = validateTriggers(imported.triggers);
      assertNoRouteConflicts(env, imported.name, triggers);
      env.store.transaction(() => {
        env.store.upsertWorkflowMeta({
          workflow: imported.name,
          description: imported.description ?? null,
          triggers,
          timeoutMs: imported.timeoutMs ?? null,
          concurrency: imported.concurrency ?? null,
          maxQueue: imported.maxQueue ?? null,
          syncResponse: imported.syncResponse ?? null,
        });
        env.store.replaceWorkflowSteps(imported.name, toSeedStepInputs(imported.steps!));
        env.store.markWorkflowSeeded(imported.name, false);
      });
      await ctx.reload("development");
      sendJson(res, 200, { ok: true, filename, name: imported.name });
    } catch (err) {
      sendJson(res, 400, { error: `import failed: ${errorMessage(err)}` });
    } finally {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    }
  });

  router.get("/api/workflows/{name}", /^\/api\/workflows\/([^/]+)$/, ({ res, env, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, env, name);
    if (!workflow) return;
    sendJson(res, 200, ctx.describe(env, workflow));
  });

  router.patch("/api/workflows/{name}", /^\/api\/workflows\/([^/]+)$/, async ({ req, res, env, ctx }, [name]) => {
    if (!ctx.requireEditable(res, env)) return;
    const workflow = ctx.requireWorkflow(res, env, name);
    if (!workflow) return;
    const body = await readJson(req);
    if (!body) {
      sendJson(res, 400, { error: "body is required" });
      return;
    }
    try {
      let triggers: Trigger[] | undefined;
      if (body.triggers !== undefined) {
        triggers = validateTriggers(body.triggers);
        assertNoRouteConflicts(env, workflow.name, triggers);
      }
      env.store.upsertWorkflowMeta({
        workflow: workflow.name,
        description:
          body.description === null
            ? null
            : typeof body.description === "string"
              ? body.description
              : undefined,
        triggers,
        timeoutMs: optionalNumber(body.timeoutMs, "timeoutMs"),
        concurrency: optionalNumber(body.concurrency, "concurrency"),
        maxQueue: optionalNumber(body.maxQueue, "maxQueue"),
        syncResponse:
          body.syncResponse === null || typeof body.syncResponse === "boolean"
            ? (body.syncResponse as boolean | null)
            : undefined,
      });
      ctx.applyWorkflowEdits(env, workflow);
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
      return;
    }
    sendJson(res, 200, ctx.describe(env, workflow));
  });

  router.delete("/api/workflows/{name}", /^\/api\/workflows\/([^/]+)$/, async ({ res, env, ctx }, [name]) => {
    if (!ctx.requireEditable(res, env)) return;
    const workflow = ctx.requireWorkflow(res, env, name);
    if (!workflow) return;
    env.store.deleteWorkflowData(workflow.name, { keepDismissed: true });
    ctx.envs.production.store.deleteWorkflowData(workflow.name, { keepDismissed: false });
    forgetQueue("development", workflow.name);
    forgetQueue("production", workflow.name);
    await ctx.reload("development");
    await ctx.reload("production");
    sendJson(res, 200, { ok: true });
  });

  router.get("/api/workflows/{name}/export", /^\/api\/workflows\/([^/]+)\/export$/, ({ res, env, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, env, name);
    if (!workflow) return;
    const source = workflowSourceFor(workflow, workflow.name, readSteps(env.store, workflow.name));
    res.writeHead(200, {
      "content-type": "text/typescript; charset=utf-8",
      "content-disposition": `attachment; filename="${workflow.name}.ts"`,
      "cache-control": "no-store",
    });
    res.end(source);
  });

  router.post("/api/workflows/{name}/duplicate", /^\/api\/workflows\/([^/]+)\/duplicate$/, async ({ req, res, env, ctx }, [sourceName]) => {
    if (!ctx.requireEditable(res, env)) return;
    const workflow = ctx.requireWorkflow(res, env, sourceName);
    if (!workflow) return;
    const body = await readJson(req);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
      sendJson(res, 400, { error: "name must be letters, digits, dashes or underscores" });
      return;
    }
    if (ctx.findWorkflow(env, name) || env.store.getWorkflowMeta(name)) {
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
    const steps = toSeedStepInputs(readSteps(env.store, workflow.name));
    try {
      assertNoRouteConflicts(env, name, nextTriggers);
      env.store.transaction(() => {
        env.store.upsertWorkflowMeta({
          workflow: name,
          description: workflow.description ?? null,
          triggers: nextTriggers,
          timeoutMs: workflow.timeoutMs ?? null,
          concurrency: workflow.concurrency ?? null,
          maxQueue: workflow.maxQueue ?? null,
          syncResponse: workflow.syncResponse ?? null,
        });
        env.store.replaceWorkflowSteps(name, steps);
        env.store.markWorkflowSeeded(name, false);
      });
      try {
        await ctx.reload("development");
      } catch (reloadErr) {
        env.store.deleteWorkflowData(name, { keepDismissed: false });
        throw new Error(`workflow could not be loaded: ${errorMessage(reloadErr)}`);
      }
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
      return;
    }
    const created = ctx.findWorkflow(ctx.envs.development, name);
    sendJson(res, 200, created ? ctx.describe(ctx.envs.development, created) : { name });
  });

  router.post("/api/workflows/{name}/sync", /^\/api\/workflows\/([^/]+)\/sync$/, async ({ res, env, ctx }, [name]) => {
    if (!ctx.requireEditable(res, env)) return;
    const workflow = ctx.requireWorkflow(res, env, name);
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
    env.store.transaction(() => {
      env.store.upsertWorkflowMeta({
        workflow: fromDisk.name,
        description: fromDisk.description ?? null,
        triggers: fromDisk.triggers,
        timeoutMs: fromDisk.timeoutMs ?? null,
        concurrency: fromDisk.concurrency ?? null,
        maxQueue: fromDisk.maxQueue ?? null,
        syncResponse: fromDisk.syncResponse ?? null,
        source: fromDisk.source ?? null,
      });
      env.store.replaceWorkflowSteps(fromDisk.name, toSeedStepInputs(fromDisk.steps ?? []));
      env.store.markWorkflowSeeded(fromDisk.name, false);
    });
    await ctx.reload(env.name);
    const fresh = ctx.findWorkflow(env, workflow.name);
    sendJson(res, 200, ctx.describe(env, fresh ?? workflow));
  });

  router.post("/api/workflows/{name}/deploy", /^\/api\/workflows\/([^/]+)\/deploy$/, async ({ req, res, env, ctx }, [name]) => {
    if (!ctx.requireEditable(res, env)) return;
    const workflow = ctx.requireWorkflow(res, env, name);
    if (!workflow) return;
    try {
      const body = await readJson(req);
      const note = typeof body?.note === "string" ? body.note : undefined;
      const version = deployWorkflow(ctx.envs, workflow.name, { note, actor: ctx.actor });
      await ctx.reload("production");
      sendJson(res, 200, {
        version,
        view: ctx.describe(env, workflow),
      });
    } catch (err) {
      sendJson(res, err instanceof PublishError ? err.status : 500, {
        error: errorMessage(err),
      });
    }
  });

  router.get("/api/workflows/{name}/versions", /^\/api\/workflows\/([^/]+)\/versions$/, ({ res, env, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, env, name);
    if (!workflow) return;
    const target = env.name === "development" ? ctx.envs.production : env;
    sendJson(res, 200, {
      deployedVersion: target.store.getWorkflowMeta(name)?.deployedVersion ?? null,
      versions: target.store.listVersions(name),
    });
  });

  router.get("/api/workflows/{name}/diff", /^\/api\/workflows\/([^/]+)\/diff$/, ({ res, env, ctx }, [name]) => {
    if (env.name !== "development") {
      sendJson(res, 400, { error: "compare diffs in the development environment" });
      return;
    }
    const workflow = ctx.requireWorkflow(res, env, name);
    if (!workflow) return;
    try {
      sendJson(res, 200, diffWorkflow(ctx.envs, name));
    } catch (err) {
      sendJson(res, err instanceof PublishError ? err.status : 500, {
        error: errorMessage(err),
      });
    }
  });

  router.post("/api/workflows/{name}/rollback", /^\/api\/workflows\/([^/]+)\/rollback$/, async ({ req, res, env, ctx }, [name]) => {
    if (env.name !== "production") {
      sendJson(res, 400, { error: "rollback runs against the production environment" });
      return;
    }
    const workflow = ctx.requireWorkflow(res, env, name);
    if (!workflow) return;
    const body = await readJson(req);
    const version = Number(body?.version);
    if (!Number.isInteger(version) || version < 1) {
      sendJson(res, 400, { error: "version must be a positive integer" });
      return;
    }
    try {
      rollbackWorkflow(ctx.envs, name, version);
      await ctx.reload("production");
      sendJson(res, 200, {
        version,
        view: ctx.describe(env, ctx.findWorkflow(env, name) ?? workflow),
      });
    } catch (err) {
      sendJson(res, err instanceof PublishError ? err.status : 500, {
        error: errorMessage(err),
      });
    }
  });

  const handleRunOrTrigger = async (
    { req, res, env, ctx }: RouteRequest,
    name: string,
    action: "run" | "trigger"
  ): Promise<void> => {
    const workflow = ctx.requireWorkflow(res, env, name);
    if (!workflow) return;
    const body = await readJson(req);
    const key = idempotencyKey(req.headers, body);
    if (key) {
      const existing = env.store.getIdempotentRun(workflow.name, key);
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
    const queued = ctx.enqueueRun(res, env, workflow, event);
    if (!queued) return;
    queued.done.catch(() => undefined);
    if (key) env.store.saveIdempotency(workflow.name, key, queued.runId);
    sendJson(res, 202, { runId: queued.runId, manualTrigger: action === "trigger" });
  };

  router.post("/api/workflows/{name}/run", /^\/api\/workflows\/([^/]+)\/run$/, (reqCtx, [name]) =>
    handleRunOrTrigger(reqCtx, name, "run")
  );

  router.post("/api/workflows/{name}/trigger", /^\/api\/workflows\/([^/]+)\/trigger$/, (reqCtx, [name]) =>
    handleRunOrTrigger(reqCtx, name, "trigger")
  );

  router.post("/api/workflows/{name}/steps/{step}/test", /^\/api\/workflows\/([^/]+)\/steps\/([^/]+)\/test$/, async ({ req, res, env, ctx }, [name, stepName]) => {
    if (!ctx.requireEditable(res, env)) return;
    const workflow = ctx.requireWorkflow(res, env, name);
    if (!workflow) return;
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
        } else {
          await step.code({ ...testDef, language: testDef.language ?? "node" });
        }
      },
    };
    const result = await execute(env.store, synthetic, event, {
      env: env.name,
      seedSteps: seed,
      emit: ctx.emitter(env.name),
      dryRun: true,
    });
    sendJson(res, 200, {
      runId: result.id,
      status: result.status,
      error: result.error ?? null,
      durationMs: result.durationMs,
      exports: result.exports,
    });
  });

  router.post("/api/workflows/{name}/steps/{step}/move", /^\/api\/workflows\/([^/]+)\/steps\/([^/]+)\/move$/, async ({ req, res, env, ctx }, [wfName, stepName]) => {
    if (!ctx.requireEditable(res, env)) return;
    const workflow = ctx.requireWorkflow(res, env, wfName);
    if (!workflow) return;
    const body = await readJson(req);
    const rows = env.store.listWorkflowSteps(workflow.name);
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
    env.store.moveWorkflowStep(workflow.name, stepName, target);
    applySteps(workflow, readSteps(env.store, workflow.name));
    sendJson(res, 200, ctx.describe(env, workflow));
  });

  router.post("/api/workflows/{name}/steps/{step}/duplicate", /^\/api\/workflows\/([^/]+)\/steps\/([^/]+)\/duplicate$/, async ({ req, res, env, ctx }, [wfName, stepName]) => {
    if (!ctx.requireEditable(res, env)) return;
    const workflow = ctx.requireWorkflow(res, env, wfName);
    if (!workflow) return;
    const rows = env.store.listWorkflowSteps(workflow.name);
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
    const stored = readSteps(env.store, workflow.name)[index];
    env.store.addWorkflowStep({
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
    applySteps(workflow, readSteps(env.store, workflow.name));
    sendJson(res, 200, ctx.describe(env, workflow));
  });

  router.put("/api/workflows/{name}/steps/{step}", /^\/api\/workflows\/([^/]+)\/steps\/([^/]+)$/, async ({ req, res, env, ctx }, [wfName, stepName]) => {
    if (!ctx.requireEditable(res, env)) return;
    const workflow = ctx.requireWorkflow(res, env, wfName);
    if (!workflow) return;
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
      env.store.updateWorkflowStep({
        workflow: workflow.name,
        name: stepName,
        newName: nextName,
        ...parsed,
      });
      applySteps(workflow, readSteps(env.store, workflow.name));
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
      return;
    }
    sendJson(res, 200, ctx.describe(env, workflow));
  });

  router.delete("/api/workflows/{name}/steps/{step}", /^\/api\/workflows\/([^/]+)\/steps\/([^/]+)$/, ({ res, env, ctx }, [wfName, stepName]) => {
    if (!ctx.requireEditable(res, env)) return;
    const workflow = ctx.requireWorkflow(res, env, wfName);
    if (!workflow) return;
    if (!workflow.steps?.some((step) => step.name === stepName)) {
      sendJson(res, 404, { error: `workflow "${workflow.name}" has no step "${stepName}"` });
      return;
    }
    if (workflow.steps.length <= 1) {
      sendJson(res, 400, { error: "a workflow needs at least one step" });
      return;
    }
    env.store.deleteWorkflowStep(workflow.name, stepName);
    applySteps(workflow, readSteps(env.store, workflow.name));
    sendJson(res, 200, ctx.describe(env, workflow));
  });

  router.post("/api/workflows/{name}/steps", /^\/api\/workflows\/([^/]+)\/steps$/, async ({ req, res, env, ctx }, [wfName]) => {
    if (!ctx.requireEditable(res, env)) return;
    const workflow = ctx.requireWorkflow(res, env, wfName);
    if (!workflow) return;
    if (!workflow.declarative) {
      sendJson(res, 409, {
        error: "this workflow is code-first; declare `steps: [...]` in its file to edit it here",
      });
      return;
    }
    const body = await readJson(req);
    try {
      const name = validateStepName(body?.name);
      if (workflow.steps?.some((step) => step.name === name)) {
        throw new Error(`step "${name}" already exists`);
      }
      const rows = env.store.listWorkflowSteps(workflow.name);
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
      env.store.addWorkflowStep({
        workflow: workflow.name,
        name,
        kind,
        language: kind === "delay" ? "" : input.language ?? "node",
        code: kind === "delay" ? "" : input.code ?? defaultStepCode(),
        delayMs: kind === "delay" ? input.delayMs ?? 0 : null,
        packages: input.packages,
        env: input.env,
        position,
        retries: input.retries,
        timeoutMs: input.timeoutMs,
        condition: input.condition,
        continueOnError: input.continueOnError,
      });
      applySteps(workflow, readSteps(env.store, workflow.name));
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
      return;
    }
    sendJson(res, 200, ctx.describe(env, workflow));
  });
}
