import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const file = resolve(import.meta.dirname, "..", "src", "ui", "lib", "i18n.js");
const source = readFileSync(file, "utf8");

function parseBlock(name) {
  const startMark = `const ${name} = {`;
  const start = source.indexOf(startMark);
  if (start === -1) throw new Error(`could not find "${startMark}"`);
  const end = source.indexOf("\n};", start);
  if (end === -1) throw new Error(`could not find end of ${name} block`);
  const block = source.slice(start + startMark.length, end);
  const keys = [];
  for (const line of block.split("\n")) {
    const match = /^\s{2}"([^"]+)"\s*:/.exec(line);
    if (match) keys.push(match[1]);
  }
  return keys;
}

function duplicates(keys) {
  const seen = new Set();
  const dup = new Set();
  for (const key of keys) {
    if (seen.has(key)) dup.add(key);
    seen.add(key);
  }
  return [...dup].sort();
}

const en = parseBlock("en");
const zh = parseBlock("zh");
const enSet = new Set(en);
const zhSet = new Set(zh);
const missingInZh = [...enSet].filter((key) => !zhSet.has(key)).sort();
const missingInEn = [...zhSet].filter((key) => !enSet.has(key)).sort();
const dupEn = duplicates(en);
const dupZh = duplicates(zh);

let failed = false;
const report = (label, list) => {
  if (list.length === 0) return;
  failed = true;
  console.error(`✗ ${label} (${list.length}):`);
  for (const key of list) console.error(`  ${key}`);
};

report("duplicate keys in en", dupEn);
report("duplicate keys in zh", dupZh);
report("missing in zh", missingInZh);
report("missing in en", missingInEn);

if (failed) process.exit(1);
console.log(`✓ i18n keys match (${en.length} en / ${zh.length} zh)`);
