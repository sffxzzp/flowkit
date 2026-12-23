import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { bundleHeader, computeBundleHash } from "./ui-bundle.mjs";

const root = resolve(import.meta.dirname, "..");
const source = resolve(root, "src", "ui", "editor-src.js");
const target = resolve(root, "src", "ui", "vendor", "codemirror.js");
const bunBin = process.env.FLOWKIT_BUN || "bun";
const tempDir = mkdtempSync(join(tmpdir(), "flowkit-ui-build-"));
const tempOut = join(tempDir, "codemirror.js");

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
    process.exitCode = 1;
  } else {
    const hash = computeBundleHash(root);
    const body = readFileSync(tempOut);
    const header = Buffer.from(bundleHeader(hash), "utf8");
    mkdirSync(dirname(target), { recursive: true });
    const tempTarget = `${target}.tmp-${process.pid}`;
    writeFileSync(tempTarget, Buffer.concat([header, body]));
    renameSync(tempTarget, target);
    console.log(`✓ built src/ui/vendor/codemirror.js (sha256 ${hash.slice(0, 12)}…)`);
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
