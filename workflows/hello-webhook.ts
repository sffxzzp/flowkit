import { defineWorkflow } from "../src/sdk/index.ts";

export default defineWorkflow({
  name: "hello-webhook",
  description: "Receives JSON on POST /hooks/hello, counts visits, replies synchronously.",
  triggers: [{ type: "webhook", path: "/hooks/hello", method: "POST" }],
  syncResponse: true,
  concurrency: 1,
  timeoutMs: 15_000,

  steps: [
    {
      name: "parse",
      language: "node",
      code: `export default defineComponent({
  async run({ steps, $ }) {
    const body = steps.trigger.event ?? {};
    const name = typeof body.name === "string" ? body.name : "world";
    const at = steps.trigger.context.timestamp;
    $.export("name", name);
    $.export("at", at);
    return { name, at };
  },
});
`,
    },
    {
      name: "count-visits",
      language: "node",
      code: `export default defineComponent({
  async run({ $ }) {
    const previous = Number($.store.get("visits") ?? 0);
    const visits = previous + 1;
    $.store.set("visits", visits);
    $.export("visits", visits);
    return visits;
  },
});
`,
    },
    {
      name: "respond",
      language: "node",
      code: `export default defineComponent({
  async run({ steps, $ }) {
    const parsed = steps["parse"];
    const visits = steps["count-visits"].visits;
    $.respond({
      status: 200,
      body: { ok: true, greeting: "hello " + parsed.name, visits, at: parsed.at },
    });
    return { responded: true };
  },
});
`,
    },
  ],
});
