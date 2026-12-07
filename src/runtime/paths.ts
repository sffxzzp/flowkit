import { resolve } from "node:path";

export function dataDir(): string {
  return resolve(process.env.FLOWKIT_DATA_DIR ?? ".data");
}

export function workflowsDir(): string {
  return resolve(process.env.FLOWKIT_WORKFLOWS ?? "workflows");
}
