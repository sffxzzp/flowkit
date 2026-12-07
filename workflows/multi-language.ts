import { defineWorkflow } from "../src/sdk/index.ts";

export default defineWorkflow({
  name: "multi-language",
  description: "Node -> Python -> Bash code steps sharing data through steps.*",
  triggers: [{ type: "manual" }, { type: "webhook", path: "/hooks/multi" }],
  timeoutMs: 30_000,

  steps: [
    {
      name: "node-step",
      language: "node",
      code: `export default defineComponent({
  async run({ steps, $ }) {
    const name = steps.trigger.event?.name ?? "world";
    $.export("greeting", "hello " + name);
    return { name, letters: name.length };
  },
});
`,
    },
    {
      name: "python-step",
      language: "python",
      code: `def handler(pd: "pipedream"):
    name = pd.steps["trigger"]["event"].get("name", "world")
    greeting = pd.steps["node-step"]["greeting"]
    pd.export("shouted", greeting.upper())
    return {"letters": len(name), "saw": greeting}
`,
    },
    {
      name: "bash-step",
      language: "bash",
      code: `NAME=$(jq -r '.trigger.event.name // "world"' "$PIPEDREAM_STEPS")
echo "bash says hi to $NAME"
echo "count:json=1" >> "$PIPEDREAM_EXPORTS"
`,
    },
  ],
});
