import type { Event, Workflow, WorkflowStepDef } from "../../sdk/types.ts";
import { newEventId } from "../../runtime/dispatch.ts";
import { execute } from "../../runtime/runner.ts";
import { readSteps } from "../../runtime/steps.ts";
import { webhookBase } from "../../runtime/webhooks.ts";
import { defaultStepCode, stepInput, validateStepName, type RouteRequest } from "../context.ts";
import { errorMessage, parseMaybe, readJson, sendJson, type Router } from "../router.ts";

function rejectCodeFirst(res: Parameters<typeof sendJson>[0], workflow: Workflow): boolean {
  if (workflow.declarative) return false;
  sendJson(res, 409, {
    error:
      "this workflow is code-first (defined by a local .ts file); edit its file directly, or declare steps[] to edit it here",
  });
  return true;
}

export function registerWorkflowStepRoutes(router: Router<RouteRequest>): void {
  router.post("/api/workflows/{name}/test-webhook", /^\/api\/workflows\/([^/]+)\/test-webhook$/, async ({ req, res, ctx }, [name]) => {
    const workflow = ctx.requireWorkflow(res, name);
    if (!workflow) return;
    const webhookTrigger = workflow.triggers.find((trigger) => trigger.type === "webhook");
    if (!webhookTrigger) {
      sendJson(res, 400, { error: `workflow \"${workflow.name}\" has no webhook trigger` });
      return;
    }
    const body = await readJson(req).catch(() => null);
    const method =
      typeof body?.method === "string" && body.method.trim()
        ? body.method.trim().toUpperCase()
        : webhookTrigger.method?.toUpperCase() ?? "POST";
    const headers: Record<string, string> = {};
    if (body?.headers && typeof body.headers === "object" && !Array.isArray(body.headers)) {
      for (const [key, value] of Object.entries(body.headers as Record<string, unknown>)) {
        headers[key.toLowerCase()] = String(value);
      }
    }
    const query: Record<string, string> = {};
    if (body?.query && typeof body.query === "object" && !Array.isArray(body.query)) {
      for (const [key, value] of Object.entries(body.query as Record<string, unknown>)) {
        query[key] = String(value);
      }
    }
    const path = webhookBase(webhookTrigger) ?? `/hooks/${workflow.name}`;
    const event: Event = {
      id: newEventId("evt_test"),
      type: "webhook",
      at: new Date().toISOString(),
      payload: body?.body === undefined ? null : body.body,
      headers,
      query,
      method,
      path,
      url: `http://localhost${path}`,
    };
    const result = await execute(ctx.runtime.store, workflow, event, {
      emit: ctx.emitter,
      dryRun: true,
    });
    const detail = ctx.runtime.store.getRun(result.id);
    sendJson(res, 200, {
      runId: result.id,
      status: result.status,
      durationMs: result.durationMs,
      response: result.response ?? null,
      steps: (detail?.steps ?? []).map((step) => ({ ...step, data: parseMaybe(step.data) })),
      logs: detail?.logs ?? [],
      error: result.error ?? null,
    });
  });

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
        } else if (testDef.kind === "filter") {
          await step.filter(testDef.name, testDef.condition ?? "");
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
      if ((parsed.kind ?? existing.kind) === "filter") {
        const condition = parsed.condition === undefined ? existing.condition : parsed.condition;
        if (!condition || !String(condition).trim()) {
          throw new Error("condition is required for filter steps");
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
      if (kind === "filter" && !(input.condition ?? "").trim()) {
        throw new Error("condition is required for filter steps");
      }
      store.addWorkflowStep({
        workflow: workflow.name,
        name,
        kind,
        language: kind === "delay" || kind === "http" || kind === "filter" ? "" : input.language ?? "node",
        code:
          kind === "delay" || kind === "filter"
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
