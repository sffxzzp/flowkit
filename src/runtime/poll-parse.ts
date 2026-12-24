import { createHash } from "node:crypto";
import type { PollFormat, PollTrigger } from "../sdk/types.ts";

export interface ParsedPollItem {
  id: string;
  value: unknown;
}

export function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return String(value);
  }
}

export function getPath(value: unknown, path: string): unknown {
  let current = value;
  for (const part of path.split(".").filter(Boolean)) {
    if (Array.isArray(current)) {
      const index = Number(part);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
      continue;
    }
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function itemId(item: unknown, field?: string): string {
  const value = field ? getPath(item, field) : undefined;
  if (value !== undefined && value !== null) return String(value);
  return createHash("sha1").update(stableJson(item)).digest("hex");
}

function fromCodePointSafe(codePoint: number, fallback: string): string {
  if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return fallback;
  try {
    return String.fromCodePoint(codePoint);
  } catch {
    return fallback;
  }
}

function decodeXmlEntities(input: string): string {
  return input.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (entity, code: string) => {
      switch (code) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default: {
          if (code.startsWith("#x") || code.startsWith("#X")) {
            const parsed = Number.parseInt(code.slice(2), 16);
            return fromCodePointSafe(parsed, entity);
          }
          if (code.startsWith("#")) {
            const parsed = Number.parseInt(code.slice(1), 10);
            return fromCodePointSafe(parsed, entity);
          }
          return entity;
        }
      }
    }
  );
}

function cleanXmlText(raw: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/i.exec(raw);
  const text = cdata ? cdata[1] : decodeXmlEntities(raw.trim());
  return text.trim();
}

function extractBlock(block: string, tag: string): string {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i").exec(block);
  return match ? cleanXmlText(match[1]) : "";
}

function extractAtomLink(block: string): string {
  const linkTags = block.match(/<link\b[^>]*\/?>/gi) ?? [];
  let fallback = "";
  for (const tag of linkTags) {
    const href = /\bhref\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? "";
    if (!href) continue;
    const rel = /\brel\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1]?.toLowerCase() ?? "";
    const value = decodeXmlEntities(href).trim();
    if (!rel || rel === "alternate") return value;
    if (!fallback) fallback = value;
  }
  return fallback;
}

export interface FeedItem {
  id: string;
  title: string;
  link: string;
  published: string;
  summary: string;
}

/**
 * Lightweight zero-dependency RSS 2.0 / Atom parser. Handles CDATA and common
 * XML entities; returns `{ id, title, link, published, summary }` per entry.
 */
export function parseRss(xml: string): FeedItem[] {
  const items: FeedItem[] = [];
  const blocks: Array<{ body: string; atom: boolean }> = [];
  const itemRe = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  let match = itemRe.exec(xml);
  while (match) {
    blocks.push({ body: match[1], atom: false });
    match = itemRe.exec(xml);
  }
  const entryRe = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
  match = entryRe.exec(xml);
  while (match) {
    blocks.push({ body: match[1], atom: true });
    match = entryRe.exec(xml);
  }
  for (const { body, atom } of blocks) {
    const title = extractBlock(body, "title");
    const link = atom ? extractAtomLink(body) : extractBlock(body, "link");
    const atomId = extractBlock(body, "id");
    const guid = extractBlock(body, "guid");
    const published =
      extractBlock(body, atom ? "published" : "pubDate") ||
      extractBlock(body, atom ? "updated" : "pubDate");
    const summary = extractBlock(body, "description") || extractBlock(body, "summary") || extractBlock(body, "content");
    const id = guid || atomId || link || title;
    items.push({
      id: id || createHash("sha1").update(stableJson(body)).digest("hex"),
      title,
      link,
      published,
      summary,
    });
  }
  return items;
}

/** Extract RSS/Atom feed items; explicit idField wins over id/link/title. */
export function parseRssItems(xml: string, trigger: PollTrigger): ParsedPollItem[] {
  return parseRss(xml).map((item) => {
    let id = "";
    if (trigger.idField) {
      const value = getPath(item, trigger.idField);
      if (value !== undefined && value !== null && String(value)) id = String(value);
    }
    if (!id) id = item.id || item.link || item.title;
    if (!id) id = createHash("sha1").update(stableJson(item)).digest("hex");
    return { id, value: item };
  });
}

/** Extract text fragment to compare: optional regex via `path`, else full text. */
export function extractTextContent(text: string, pattern?: string): string {
  const source = pattern?.trim();
  if (!source) return text;
  const match = new RegExp(source, "m").exec(text);
  if (!match) return "";
  return match[1] ?? match[0];
}

export function hashText(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Extract JSON API items; preserves the pre-existing behavior and dedupe keys. */
export function parseJsonItems(body: unknown, trigger: PollTrigger): ParsedPollItem[] {
  const list = trigger.path ? getPath(body, trigger.path) : body;
  const items = Array.isArray(list) ? list : list === undefined || list === null ? [] : [list];
  return items.map((item) => ({ id: itemId(item, trigger.idField), value: item }));
}

/**
 * Parse a poll response body according to the trigger format.
 * JSON and RSS return items; text change detection is handled by the scheduler
 * because it compares hashes across polls.
 */
export function parsePollResponse(
  format: Exclude<PollFormat, "text">,
  text: string,
  trigger: PollTrigger
): ParsedPollItem[] {
  if (format === "rss") return parseRssItems(text, trigger);
  return parseJsonItems(JSON.parse(text) as unknown, trigger);
}
