import type { Trigger, WorkflowStepDef } from "../sdk/types.ts";
import type { Runtime } from "./runtime.ts";
import { readSteps } from "./steps.ts";
import { fromJson } from "./store/types.ts";

export interface BundleWorkflow {
  name: string;
  displayName: string | null;
  category: string | null;
  description: string | null;
  triggers: Trigger[];
  timeoutMs: number | null;
  retries: number | null;
  concurrency: number | null;
  maxQueue: number | null;
  syncResponse: boolean | null;
  muteAlerts: boolean;
  enabled: boolean;
  steps: WorkflowStepDef[];
}

export interface WorkflowBundle {
  format: "flowkit-bundle";
  version: 1;
  exportedAt: string;
  workflows: BundleWorkflow[];
  /** Present only when includeStores is true. Names map to key/value records. */
  stores?: Record<string, Record<string, unknown>>;
}

/**
 * Build a portable bundle of declarative workflow definitions (and optionally
 * Data Store records). Secrets and run history are never included.
 */
export function exportBundle(
  runtime: Runtime,
  options: { names?: string[]; includeStores?: boolean } = {}
): WorkflowBundle {
  const requested = options.names && options.names.length > 0 ? options.names : null;
  const names = requested ?? runtime.workflows.map((workflow) => workflow.name);
  const workflows: BundleWorkflow[] = [];
  for (const name of names) {
    const workflow = runtime.workflows.find((candidate) => candidate.name === name);
    if (!workflow) throw new Error(`unknown workflow "${name}"`);
    if (!workflow.declarative) continue;
    const meta = runtime.store.getWorkflowMeta(name);
    workflows.push({
      name,
      displayName: workflow.displayName ?? meta?.displayName ?? null,
      category: workflow.category ?? meta?.category ?? null,
      description: workflow.description ?? null,
      triggers: workflow.triggers ?? [],
      timeoutMs: workflow.timeoutMs ?? null,
      retries: workflow.retries ?? null,
      concurrency: workflow.concurrency ?? null,
      maxQueue: workflow.maxQueue ?? null,
      syncResponse: workflow.syncResponse ?? null,
      muteAlerts: workflow.muteAlerts === true || meta?.muteAlerts === true,
      // errorWebhook is intentionally omitted: alert URLs often embed auth tokens.
      enabled: workflow.enabled !== false,
      steps: readSteps(runtime.store, name),
    });
  }

  const bundle: WorkflowBundle = {
    format: "flowkit-bundle",
    version: 1,
    exportedAt: new Date().toISOString(),
    workflows,
  };

  if (options.includeStores) {
    const stores: Record<string, Record<string, unknown>> = {};
    for (const info of runtime.store.listDataStores()) {
      if (info.name === "_sources") continue;
      const entries: Record<string, unknown> = {};
      for (const entry of runtime.store.listKVEntries(info.name)) {
        entries[entry.key] = fromJson<unknown>(entry.value);
      }
      stores[info.name] = entries;
    }
    bundle.stores = stores;
  }

  return bundle;
}
