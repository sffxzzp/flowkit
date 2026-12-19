import { defineWorkflow } from "../src/sdk/index.ts";

/**
 * Fetches a user from an HTTP API with retries, skips empty results.
 * Editable step-by-step in the builder; point it at any JSON endpoint with
 * API_SYNC_URL (or a secret of the same name).
 */
export default defineWorkflow({
  name: "api-sync",
  description: "Fetches a user from an HTTP API with retries, skips empty results.",
  triggers: [{ type: "manual" }, { type: "webhook", path: "/hooks/api-sync", method: "POST" }],
  concurrency: 2,
  maxQueue: 50,
  timeoutMs: 30_000,

  steps: [
    {
      name: "read-input",
      language: "node",
      code: `export default defineComponent({
  async run({ steps, $ }) {
    const input = steps.trigger.event ?? {};
    if (!input.userId) $.flow.exit("missing userId");
    $.export("userId", input.userId);
    return input.userId;
  },
});
`,
    },
    {
      name: "fetch-user",
      language: "node",
      retries: 3,
      timeoutMs: 8_000,
      code: `export default defineComponent({
  async run({ steps, $ }) {
    const userId = steps["read-input"].userId;
    const url = process.env.API_SYNC_URL ?? "https://jsonplaceholder.typicode.com/users/1";
    const response = await fetch(url + "?userId=" + encodeURIComponent(userId), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error("upstream " + response.status);
    const user = await response.json();
    $.export("user", user);
    return user;
  },
});
`,
    },
    {
      name: "summarize",
      language: "node",
      code: `export default defineComponent({
  async run({ steps, $ }) {
    const user = steps["fetch-user"].user;
    const summary = {
      userId: steps["read-input"].userId,
      keys: Object.keys(user),
      fetchedAt: new Date().toISOString(),
    };
    $.export("summary", summary);
    $.log("synced " + summary.userId + " (" + summary.keys.length + " fields)");
    return summary;
  },
});
`,
    },
  ],
});
