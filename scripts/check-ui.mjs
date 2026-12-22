import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..", "src", "ui");
const files = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "vendor") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (entry.endsWith(".js")) files.push(full);
  }
}

walk(root);
files.sort();

let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status !== 0) {
    failed += 1;
    console.error(`✗ ${relative(process.cwd(), file)}`);
    if (result.stderr) console.error(result.stderr.trim());
  }
}

if (failed > 0) {
  console.error(`\n${failed} UI script(s) failed syntax check`);
  process.exit(1);
}
console.log(`✓ ${files.length} UI script(s) passed syntax check`);
