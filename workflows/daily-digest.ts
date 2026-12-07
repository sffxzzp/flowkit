import { defineWorkflow } from "../src/sdk/index.ts";

export default defineWorkflow({
  name: "daily-digest",
  description: "Cron at 08:00 Asia/Shanghai: builds a digest and remembers the previous run.",
  triggers: [{ type: "cron", schedule: "0 8 * * *", timezone: "Asia/Shanghai" }],
  timeoutMs: 30_000,

  steps: [
    {
      name: "load-state",
      language: "node",
      code: `export default defineComponent({
  async run({ $ }) {
    const state = $.store.get("state") ?? { lastRunAt: null, runs: 0 };
    $.export("state", state);
    return state;
  },
});
`,
    },
    {
      name: "settle",
      language: "node",
      code: `export default defineComponent({
  async run() {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { settled: true };
  },
});
`,
    },
    {
      name: "build-digest",
      language: "node",
      code: `export default defineComponent({
  async run({ steps, $ }) {
    const state = steps["load-state"].state;
    const runs = Number(state.runs ?? 0) + 1;
    const digest = {
      runs,
      since: state.lastRunAt,
      generatedAt: new Date().toISOString(),
    };
    $.store.set("state", { lastRunAt: digest.generatedAt, runs });
    $.log("digest #" + digest.runs + " since " + (digest.since ?? "first run"));
    return digest;
  },
});
`,
    },
  ],
});
