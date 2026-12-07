/**
 * Structured logging. Text remains the default for local development; set
 * FLOWKIT_LOG_FORMAT=json for one JSON object per line, which is what log
 * shippers expect. Fields are additive so existing greps keep working.
 */
export interface LogFields {
  level?: "info" | "warn" | "error";
  env?: string;
  workflow?: string;
  runId?: string;
  step?: string;
  event?: string;
  [key: string]: unknown;
}

export function logStructured(message: string, fields: LogFields = {}): void {
  const level = fields.level ?? "info";
  if ((process.env.FLOWKIT_LOG_FORMAT ?? "text").toLowerCase() === "json") {
    const { level: _level, ...rest } = fields;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg: message,
      ...rest,
    });
    if (level === "error") console.error(line);
    else console.log(line);
    return;
  }
  const prefix = [
    fields.env ? `[${fields.env}]` : "",
    fields.workflow ? `[${fields.workflow}]` : "",
    fields.step ? `${fields.step}:` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const line = `${prefix}${prefix ? " " : ""}${message}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
