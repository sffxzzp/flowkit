import { t } from "./i18n.js";

const BLANK_STEP_CODE = `export default defineComponent({
  async run({ steps, $ }) {
    $.export("ok", true);
    return { hello: "world" };
  },
});
`;

const CRON_MONITOR_NODE_CODE = `export default defineComponent({
  async run({ steps, $ }) {
    const items = Array.isArray(steps.fetch_items?.data) ? steps.fetch_items.data : [];
    const fresh = [];
    for (const item of items) {
      const id = String(item?.id ?? JSON.stringify(item));
      if ($.store.setIfAbsent(\`seen:\${id}\`, Date.now(), { ttlMs: 7 * 24 * 60 * 60 * 1000 })) {
        fresh.push(item);
      }
    }
    $.log(\`new items: \${fresh.length}\`);
    return { fresh, count: fresh.length };
  },
});
`;

const PYTHON_DAILY_CODE = `import os
import time

# Top-level Python script: pd is always injected, no handler needed.
last = pd.store.get("last_run")
now = time.strftime("%Y-%m-%d %H:%M:%S")
pd.store.set("last_run", now)

api_key = os.environ.get("API_KEY", "")
pd.log(f"daily script ran at {now}; previous={last}; api_key={'set' if api_key else 'missing'}")

pd.export("ran_at", now)
pd.export("previous", last)
pd.export("api_key_set", bool(api_key))
`;

export const WORKFLOW_TEMPLATES = [
  {
    id: "blank",
    nameKey: "templates.blank.name",
    descKey: "templates.blank.desc",
    build: () => ({
      triggers: [{ type: "manual" }],
      steps: [{ name: "step_1", kind: "code", language: "node", code: BLANK_STEP_CODE }],
    }),
  },
  {
    id: "cron-monitor",
    nameKey: "templates.cronMonitor.name",
    descKey: "templates.cronMonitor.desc",
    build: () => ({
      triggers: [{ type: "cron", schedule: "0 * * * *" }],
      steps: [
        {
          name: "fetch_items",
          kind: "http",
          code: JSON.stringify(
            { method: "GET", url: "https://api.example.com/items" },
            null,
            2
          ),
        },
        { name: "dedupe", kind: "code", language: "node", code: CRON_MONITOR_NODE_CODE },
        { name: "has_new", kind: "filter", condition: "steps.dedupe.count > 0" },
        {
          name: "notify",
          kind: "http",
          code: JSON.stringify(
            {
              method: "POST",
              url: "https://hooks.example.com/notify",
              headers: { "content-type": "application/json" },
              body: '{"text":"{{steps.dedupe.count}} new item(s) from flowkit"}',
            },
            null,
            2
          ),
        },
      ],
    }),
  },
  {
    id: "webhook-filter",
    nameKey: "templates.webhookFilter.name",
    descKey: "templates.webhookFilter.desc",
    build: (fields) => ({
      triggers: [{ type: "webhook", path: `/hooks/${fields.name}`, method: "POST" }],
      steps: [
        {
          name: "only_important",
          kind: "filter",
          condition: "Boolean(trigger.event.important)",
        },
        {
          name: "forward",
          kind: "http",
          code: JSON.stringify(
            {
              method: "POST",
              url: "https://hooks.example.com/incoming",
              headers: { "content-type": "application/json" },
              body: '{"message":"{{steps.trigger.event.body.message}}","source":"flowkit"}',
            },
            null,
            2
          ),
        },
      ],
    }),
  },
  {
    id: "python-cron",
    nameKey: "templates.pythonCron.name",
    descKey: "templates.pythonCron.desc",
    build: () => ({
      triggers: [{ type: "cron", schedule: "0 9 * * *" }],
      steps: [{ name: "daily_script", kind: "code", language: "python", code: PYTHON_DAILY_CODE }],
    }),
  },
];

export function templateList() {
  return WORKFLOW_TEMPLATES.map((tpl) => ({
    id: tpl.id,
    name: t(tpl.nameKey),
    description: t(tpl.descKey),
  }));
}

export function templateDescription(id) {
  const tpl = WORKFLOW_TEMPLATES.find((item) => item.id === id) ?? WORKFLOW_TEMPLATES[0];
  return t(tpl.descKey);
}

/** Build a POST /api/workflows/import payload for a built-in template. */
export function buildTemplatePayload(templateId, fields) {
  const tpl = WORKFLOW_TEMPLATES.find((item) => item.id === templateId);
  if (!tpl) return null;
  const built = tpl.build(fields);
  const payload = {
    name: fields.name,
    triggers: built.triggers,
    steps: built.steps,
  };
  if (fields.displayName) payload.displayName = fields.displayName;
  if (fields.category) payload.category = fields.category;
  if (fields.description) payload.description = fields.description;
  return payload;
}
