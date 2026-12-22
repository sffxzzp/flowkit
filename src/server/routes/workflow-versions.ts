import type { RouteRequest } from "../context.ts";
import {
  createSnapshot,
  deleteSnapshot,
  diffWorkflow,
  rollbackWorkflow,
  VersionError,
} from "../../runtime/versions.ts";
import { errorMessage, readJson, sendJson, type Router } from "../router.ts";

function versionErrorStatus(err: unknown): number {
  return err instanceof VersionError ? err.status : 500;
}

export function registerWorkflowVersionRoutes(router: Router<RouteRequest>): void {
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

}
