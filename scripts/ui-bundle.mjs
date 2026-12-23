import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** First-line marker written into src/ui/vendor/codemirror.js by build:ui. */
const HEADER_PATTERN = /^\/\* flowkit-ui-bundle sha256=([a-f0-9]{64}) \*\/$/;

/**
 * Hash the editor source and the direct CodeMirror versions from package.json.
 * The compiled bundle bytes differ between Bun versions, so only inputs are
 * hashed; this keeps check:bundle stable across runtimes and operating systems.
 */
export function computeBundleHash(root = resolve(import.meta.dirname, "..")) {
  const source = readFileSync(resolve(root, "src", "ui", "editor-src.js"), "utf8");
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  const versions = {};
  for (const section of ["dependencies", "devDependencies"]) {
    for (const [name, version] of Object.entries(pkg[section] ?? {})) {
      if (name === "codemirror" || name.startsWith("@codemirror/")) {
        versions[name] = String(version);
      }
    }
  }
  const sorted = Object.fromEntries(
    Object.entries(versions).sort(([a], [b]) => a.localeCompare(b))
  );
  return createHash("sha256")
    .update("flowkit-ui-bundle-v1\n")
    .update(source)
    .update("\n")
    .update(JSON.stringify(sorted))
    .digest("hex");
}

export function bundleHeader(hash) {
  return `/* flowkit-ui-bundle sha256=${hash} */\n`;
}

export function parseBundleHeader(text) {
  const firstLine = text.split("\n", 1)[0]?.replace(/\r$/, "") ?? "";
  return HEADER_PATTERN.exec(firstLine)?.[1] ?? null;
}
