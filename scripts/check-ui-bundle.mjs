import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const source = resolve(root, "src", "ui", "editor-src.js");
const committed = resolve(root, "src", "ui", "vendor", "codemirror.js");
const bunBin = process.env.FLOWKIT_BUN || "bun";
const tempDir = mkdtempSync(join(tmpdir(), "flowkit-ui-bundle-"));
const tempOut = join(tempDir, "codemirror.js");

let failed = false;
try {
  const result = spawnSync(
    bunBin,
    ["build", source, "--minify", "--format=iife", `--outfile=${tempOut}`],
    { cwd: root, encoding: "utf8" }
  );
  if (result.error || result.status !== 0) {
    console.error("✗ failed to build src/ui/editor-src.js");
    if (result.error) console.error(result.error.message);
    if (result.stderr) console.error(result.stderr.trim());
    failed = true;
  } else if (!existsSync(committed)) {
    console.error("✗ src/ui/vendor/codemirror.js is missing; run bun run build:ui");
    failed = true;
  } else {
    const fresh = readFileSync(tempOut);
    const current = readFileSync(committed);
    if (!fresh.equals(current)) {
      console.error("✗ src/ui/vendor/codemirror.js is out of date with src/ui/editor-src.js");
      console.error("  run `bun run build:ui` and commit the result");
      failed = true;
    }
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log("✓ UI editor bundle is up to date");
