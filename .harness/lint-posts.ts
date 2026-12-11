#!/usr/bin/env bun
import { readFileSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import remarkParse from "remark-parse";
import { unified } from "unified";

const repoRoot = realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));
const postsDir = join(repoRoot, "posts");
const FILENAME = /^(\d{4}-\d{2}-\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
const BANNED_TITLE_WORDS = ["一文读懂", "深度解析", "浅谈", "你必须知道", "99% 的人", "99%的人"];
const ESCALATION_WORDS = ["本质上", "归根结底", "说到底", "更深一层", "根源在于"];
const STRAWMAN_PHRASES = ["有人可能会问", "你可能会觉得", "你可能会问", "有人会说"];
const PARAGRAPH_OPENERS = ["值得注意的是", "事实上", "此外", "然而"];
const DRAMA_WORDS = ["迎头相撞", "死局", "钉死", "铁律", "死规矩", "浮出", "撕开", "掀开", "下刀", "横竖", "真相", "盲区", "接缝", "纹丝不动", "干干净净", "硬生生", "当场", "顺手牵羊", "一劳永逸", "从来不是", "唯一正确"];
const INTENSIFIERS = ["必须", "绝不", "根本", "绝对", "彻底"];
const INFERENCE_LABELS = ["推断：", "未验证假设"];
const MAX_INTENSIFIERS_PER_1000 = 1;
const MAX_PARAGRAPH_CHARS = 300;
const MAX_PUNCH_PARAGRAPH_CHARS = 20;
const SERIES_LABELS = ["上文", "下文", "旁支"] as const;

const markdown = unified().use(remarkParse);

export type FindingSeverity = "error" | "warning";

export interface LintFinding {
  file: string;
  severity: FindingSeverity;
  line: number;
  rule: string;
  message: string;
}

export interface LintPostsSummary {
  postCount: number;
  errorCount: number;
  warningCount: number;
  findings: LintFinding[];
  formatted: string[];
  summary: string;
}

interface Position {
  start: { line: number };
  end: { line: number };
}

interface MdastNode {
  type: string;
  value?: string;
  alt?: string | null;
  url?: string;
  identifier?: string;
  ordered?: boolean | null;
  depth?: number;
  position?: Position;
  children?: MdastNode[];
}

type FrontmatterResult =
  | { status: "missing" | "empty" | "non-mapping"; body: string; bodyStartLine: number }
  | { status: "invalid"; error: Error; body: string; bodyStartLine: number }
  | { status: "ok"; data: Record<string, unknown>; body: string; bodyStartLine: number };

interface ParagraphInfo {
  text: string;
  line: number;
  isQuote: boolean;
}

interface SeriesItem {
  line: number;
  linked: boolean;
}

export function listPosts(dir = postsDir): string[] {
  return [...new Bun.Glob("*.md").scanSync({ cwd: dir, onlyFiles: true })]
    .sort()
    .map((name) => join(dir, name));
}

function splitFrontmatter(text: string): FrontmatterResult {
  const normalized = text.replaceAll("\r\n", "\n").replace(/^\uFEFF/, "");
  const open = /^---[ \t]*\n/.exec(normalized);
  if (!open) return { status: "missing", body: normalized, bodyStartLine: 1 };
  const rest = normalized.slice(open[0].length);
  const close = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(rest);
  if (!close) return { status: "missing", body: normalized, bodyStartLine: 1 };
  const body = rest.slice(close.index + close[0].length);
  const bodyStartLine = normalized.slice(0, normalized.length - body.length).split("\n").length;
  let data: unknown;
  try {
    data = Bun.YAML.parse(rest.slice(0, close.index));
  } catch (error) {
    return {
      status: "invalid",
      error: error instanceof Error ? error : new Error(String(error)),
      body,
      bodyStartLine,
    };
  }
  if (data === null || data === undefined) {
    return { status: "empty", body, bodyStartLine };
  }
  if (typeof data !== "object" || Array.isArray(data) || data instanceof Date) {
    return { status: "non-mapping", body, bodyStartLine };
  }
  return { status: "ok", data: data as Record<string, unknown>, body, bodyStartLine };
}

function walk(node: MdastNode, visit: (node: MdastNode, ancestors: readonly MdastNode[]) => void, ancestors: readonly MdastNode[] = []): void {
  visit(node, ancestors);
  for (const child of node.children ?? []) walk(child, visit, [...ancestors, node]);
}

function lineOf(node: MdastNode, bodyStartLine: number): number {
  return bodyStartLine + (node.position?.start.line ?? 1) - 1;
}

function inlineText(node: MdastNode): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value ?? "";
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  if (node.type === "break" || node.type === "html") return "";
  return (node.children ?? []).map(inlineText).join("");
}

function normalizeIdentifier(identifier: string): string {
  return identifier.toLowerCase().replace(/\s+/g, " ").trim();
}

function linkUrl(node: MdastNode, definitions: ReadonlyMap<string, string>): string | null {
  if (node.type === "link") return node.url ?? null;
  if (node.type === "linkReference" && node.identifier !== undefined) {
    return definitions.get(normalizeIdentifier(node.identifier)) ?? null;
  }
  return null;
}

function notesTarget(url: string): string | null {
  const base = url.split(/[?#]/)[0] ?? "";
  return /^\/notes\/([^/)#]+)\/?/.exec(base)?.[1] ?? null;
}

function isTableDelimiter(line: string): boolean {
  return line.includes("|") && line.includes("-") && /^[\s|:-]+$/.test(line);
}

function collectTableLines(tree: MdastNode, bodyLines: readonly string[]): Set<number> {
  const lines = new Set<number>();
  walk(tree, (node) => {
    if (node.type !== "paragraph" || !node.position) return;
    const start = node.position.start.line;
    if (!(bodyLines[start - 1] ?? "").includes("|") || !isTableDelimiter(bodyLines[start] ?? "")) return;
    for (let line = start; line <= node.position.end.line; line++) lines.add(line);
  });
  return lines;
}

function isImageOnlyParagraph(node: MdastNode): boolean {
  const meaningful = (node.children ?? []).filter((child) => child.type !== "text" || (child.value ?? "").trim() !== "");
  return meaningful.length > 0 && meaningful.every((child) => child.type === "image" || child.type === "imageReference");
}

function collectDefinitions(tree: MdastNode): Map<string, string> {
  const definitions = new Map<string, string>();
  walk(tree, (node) => {
    if (node.type === "definition" && node.identifier !== undefined && node.url !== undefined) {
      definitions.set(normalizeIdentifier(node.identifier), node.url);
    }
  });
  return definitions;
}

function collectParagraphs(
  tree: MdastNode,
  bodyLines: readonly string[],
  bodyStartLine: number,
  tableLines: ReadonlySet<number>,
): ParagraphInfo[] {
  const paragraphs: ParagraphInfo[] = [];
  walk(tree, (node, ancestors) => {
    if (node.type !== "paragraph" || !node.position) return;
    if (ancestors.some(({ type }) => type === "listItem" || type === "tableCell")) return;
    if (tableLines.has(node.position.start.line) || isImageOnlyParagraph(node)) return;
    if ((bodyLines[node.position.start.line - 1] ?? "").trimStart().startsWith("|")) return;
    paragraphs.push({
      text: inlineText(node),
      line: bodyStartLine + node.position.start.line - 1,
      isQuote: ancestors.some(({ type }) => type === "blockquote"),
    });
  });
  return paragraphs;
}

function collectSeries(tree: MdastNode, definitions: ReadonlyMap<string, string>, bodyStartLine: number): Map<string, SeriesItem> {
  const items = new Map<string, SeriesItem>();
  walk(tree, (node, ancestors) => {
    if (node.type !== "listItem" || !node.position) return;
    const parent = ancestors.at(-1);
    if (parent?.type !== "list" || parent.ordered) return;
    if (ancestors.some(({ type }) => type === "blockquote")) return;
    const first = node.children?.[0];
    if (first?.type !== "paragraph") return;
    const label = /^(上文|下文|旁支)\s*[：:]/.exec(inlineText(first).trimStart())?.[1];
    if (!label) return;
    let linked = false;
    walk(node, (child) => {
      if (linked) return;
      const url = linkUrl(child, definitions);
      if (url && notesTarget(url)) linked = true;
    });
    items.set(label, { line: bodyStartLine + node.position.start.line - 1, linked });
  });
  return items;
}

function charCount(text: string): number {
  return text.replace(/[A-Za-z0-9_.+-]+/g, "x").replace(/\s/g, "").length;
}

function sentencesOf(text: string): string[] {
  const sentences: string[] = [];
  let current = "";
  let quoteDepth = 0;
  for (const char of text) {
    current += char;
    if ("「“".includes(char)) quoteDepth++;
    else if ("」”".includes(char)) quoteDepth = Math.max(0, quoteDepth - 1);
    else if (quoteDepth === 0 && "。！？!?".includes(char)) {
      sentences.push(current.trim());
      current = "";
    }
  }
  if (current.trim()) sentences.push(current.trim());
  return sentences;
}

export function lintPost(file: string, publishedSlugs: ReadonlySet<string>): LintFinding[] {
  const findings: LintFinding[] = [];
  const report = (severity: FindingSeverity, line: number, rule: string, message: string): void => {
    findings.push({ file, severity, line, rule, message });
  };
  const text = readFileSync(file, "utf8");
  const name = basename(file);
  const parsed = splitFrontmatter(text);

  if (parsed.status === "invalid") {
    report("error", 1, "frontmatter", `invalid YAML frontmatter: ${parsed.error.message}`);
    return findings;
  }
  if (parsed.status === "missing") {
    report("error", 1, "frontmatter", "missing YAML frontmatter block");
    return findings;
  }
  if (parsed.status === "empty") {
    report("error", 1, "frontmatter", "frontmatter is empty");
    return findings;
  }
  if (parsed.status === "non-mapping") {
    report("error", 1, "frontmatter", "frontmatter must be a YAML mapping");
    return findings;
  }
  if (parsed.status !== "ok") return findings;
  const { data, body, bodyStartLine } = parsed;
  const fileMatch = name.match(FILENAME);
  if (!fileMatch) report("error", 1, "filename", `expected posts/<YYYY-MM-DD>-<slug>.md, got ${name}`);

  const title = typeof data.title === "string" && data.title.trim() ? data.title : null;
  const slug = typeof data.slug === "string" && data.slug.trim() ? data.slug.trim() : null;
  if (!title) report("error", 2, "frontmatter", "missing title");
  if (!slug) report("error", 2, "frontmatter", "missing slug");
  else if (fileMatch && slug !== fileMatch[2]) report("error", 2, "frontmatter", `slug "${slug}" does not match filename slug "${fileMatch[2]}"`);
  if (data.language !== "zh-CN") report("error", 2, "frontmatter", `language must be zh-CN, got ${String(data.language ?? "nothing")}`);
  if (typeof data.description !== "string" || !data.description.trim()) report("error", 2, "frontmatter", "description must be a non-empty string");
  if (!Array.isArray(data.tags) || data.tags.length === 0 || !data.tags.every((tag: unknown) => typeof tag === "string" && tag.trim() !== "")) {
    report("error", 2, "frontmatter", "tags must be a non-empty YAML list of strings");
  }

  for (const word of BANNED_TITLE_WORDS) {
    if (title?.includes(word)) report("error", 2, "title-banned-word", `title contains 「${word}」 (WRITING.md §2)`);
  }

  const tree = markdown.parse(body) as unknown as MdastNode;
  const bodyLines = body.split("\n");
  const definitions = collectDefinitions(tree);
  const tableLines = collectTableLines(tree, bodyLines);

  walk(tree, (node) => {
    if (node.type !== "link" && node.type !== "linkReference") return;
    const url = linkUrl(node, definitions);
    const target = url ? notesTarget(url) : null;
    if (target && !publishedSlugs.has(target)) {
      report("error", lineOf(node, bodyStartLine), "internal-link", `/notes/${target}/ does not match any post slug`);
    }
  });

  let lastLine = 1;
  walk(tree, (node) => {
    if (node.position) lastLine = bodyStartLine + node.position.end.line - 1;
  });

  const seriesItems = collectSeries(tree, definitions, bodyStartLine);
  const prevItem = seriesItems.get("上文");
  if (!prevItem) {
    report("error", lastLine, "series-links", "ending lacks the 「上文」 item (BRIEF.md §2)");
  }
  for (const label of ["下文", "旁支"] as const) {
    const item = seriesItems.get(label);
    if (item && !item.linked) {
      report("error", item.line, "series-links", `「${label}」 names no /notes/<slug>/ link; point it at a published post or drop it until one exists`);
    }
  }
  const missing = SERIES_LABELS.filter((label) => !seriesItems.has(label));
  if (prevItem && missing.length) {
    report("warning", prevItem.line, "series-links", `ending lacks ${missing.map((l) => `「${l}」`).join("")}; only a series-first post may, and it must be backfilled when the next post publishes`);
  }

  const paragraphs = collectParagraphs(tree, bodyLines, bodyStartLine, tableLines);
  const openerParagraphs = paragraphs.filter((p) => PARAGRAPH_OPENERS.some((opener) => p.text.startsWith(opener)));
  const proseChars = paragraphs.reduce((sum, p) => sum + charCount(p.text), 0);
  const openerLimit = Math.max(1, Math.floor(proseChars / 1000));
  if (openerParagraphs.length > openerLimit) {
    for (const p of openerParagraphs) {
      report("warning", p.line, "paragraph-opener", `${openerParagraphs.length} paragraphs open with a connector, limit ${openerLimit} for this length (WRITING.md §5)`);
    }
  }

  for (const paragraph of paragraphs) {
    const chars = charCount(paragraph.text);
    if (chars > MAX_PARAGRAPH_CHARS) {
      report("warning", paragraph.line, "paragraph-length", `paragraph has ${chars} chars, limit ${MAX_PARAGRAPH_CHARS} (WRITING.md §5)`);
    }
    const isPunchLine = !paragraph.isQuote && sentencesOf(paragraph.text).length === 1 && chars <= MAX_PUNCH_PARAGRAPH_CHARS && !/[：:]$/.test(paragraph.text) && !/\d/.test(paragraph.text);
    if (isPunchLine) {
      report("warning", paragraph.line, "punch-paragraph", `「${paragraph.text}」 stands alone as a verdict; fold it into the paragraph whose evidence it sums up (WRITING.md §5)`);
    }
  }

  walk(tree, (node) => {
    if (node.type !== "heading" || (node.depth ?? 0) < 2) return;
    if (/[？?]$/.test(inlineText(node).trimEnd())) {
      report("warning", lineOf(node, bodyStartLine), "question-heading", "heading is a question; name what the section covers (WRITING.md §4)");
    }
  });

  const seenWarnings = new Set<string>();
  const addOnce = (line: number, rule: string, message: string): void => {
    const key = `${line}\0${rule}\0${message}`;
    if (seenWarnings.has(key)) return;
    seenWarnings.add(key);
    report("warning", line, rule, message);
  };
  const lineTexts = new Map<number, { text: string; inHeading: boolean }>();
  walk(tree, (node, ancestors) => {
    if (node.type !== "text" || !node.position || node.value === undefined) return;
    const inHeading = ancestors.some(({ type }) => type === "heading");
    const startLine = node.position.start.line;
    node.value.split("\n").forEach((segment, index) => {
      const relativeLine = startLine + index;
      const entry = lineTexts.get(relativeLine) ?? { text: "", inHeading: false };
      entry.text += segment;
      entry.inHeading ||= inHeading;
      lineTexts.set(relativeLine, entry);
    });
  });
  const intensifierHits: Array<{ word: string; line: number }> = [];
  for (const [relativeLine, entry] of [...lineTexts].sort(([a], [b]) => a - b)) {
    const line = bodyStartLine + relativeLine - 1;
    const raw = bodyLines[relativeLine - 1] ?? "";
    const skipped = entry.inHeading || tableLines.has(relativeLine) || raw.trimStart().startsWith("|");
    if (!skipped) {
      for (const word of DRAMA_WORDS) {
        if (entry.text.includes(word)) addOnce(line, "drama-word", `「${word}」; say who did what and what happened (WRITING.md §6)`);
      }
      for (const label of INFERENCE_LABELS) {
        if (entry.text.includes(label)) addOnce(line, "inference-label", `「${label}」; state the uncertainty in plain words inside the sentence (WRITING.md §7)`);
      }
      for (const word of INTENSIFIERS) {
        for (let i = entry.text.indexOf(word); i !== -1; i = entry.text.indexOf(word, i + 1)) intensifierHits.push({ word, line });
      }
    }
    for (const word of ESCALATION_WORDS) {
      if (entry.text.includes(word)) addOnce(line, "escalation-word", `「${word}」 (WRITING.md §6 升维)`);
    }
    for (const phrase of STRAWMAN_PHRASES) {
      if (entry.text.includes(phrase)) addOnce(line, "strawman", `「${phrase}」 (WRITING.md §6 假想反驳; a real question needs who asked it)`);
    }
  }
  const intensifierLimit = Math.max(1, Math.floor((proseChars * MAX_INTENSIFIERS_PER_1000) / 1000));
  if (intensifierHits.length > intensifierLimit) {
    for (const { word, line } of intensifierHits) {
      report("warning", line, "intensifier", `「${word}」: ${intensifierHits.length} intensifiers, limit ${intensifierLimit} for this length; give the condition and consequence instead (WRITING.md §6)`);
    }
  }

  return findings;
}

export function formatFinding({ file, severity, line, rule, message }: LintFinding): string {
  const path = relative(repoRoot, file).replaceAll("\\", "/");
  if (process.env.GITHUB_ACTIONS === "true") return `::${severity} file=${path},line=${line},title=${rule}::${message}`;
  return `${path}:${line}: ${severity} ${rule}: ${message}`;
}

export function lintPosts(targetFiles?: readonly string[], dir = postsDir): LintPostsSummary {
  const allPosts = listPosts(dir);
  const publishedSlugs = new Set(
    allPosts.map((file) => basename(file).match(FILENAME)?.[2]).filter((slug): slug is string => Boolean(slug)),
  );
  const targets = targetFiles && targetFiles.length > 0 ? targetFiles.map((arg) => resolve(arg)) : allPosts;
  const findings = targets.flatMap((file) => lintPost(file, publishedSlugs));
  const formatted = findings.map(formatFinding);
  const errorCount = findings.filter((f) => f.severity === "error").length;
  const warningCount = findings.length - errorCount;
  const summary = `${targets.length} post(s), ${errorCount} error(s), ${warningCount} warning(s)`;
  return { postCount: targets.length, errorCount, warningCount, findings, formatted, summary };
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

if (process.argv[1] && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))) {
  const result = lintPosts(process.argv.slice(2));
  for (const line of result.formatted) console.log(line);
  console.log(`lint-posts: ${result.summary}`);
  process.exitCode = result.errorCount ? 1 : 0;
}
