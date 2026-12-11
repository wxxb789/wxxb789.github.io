#!/usr/bin/env node
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { parse as parseYaml } from "yaml";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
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
const SERIES_LABELS = ["上文", "下文", "旁支"];

const markdown = unified().use(remarkParse);

function listPosts() {
  return readdirSync(postsDir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => join(postsDir, name));
}

function splitFrontmatter(text) {
  const normalized = text.replaceAll("\r\n", "\n").replace(/^\uFEFF/, "");
  const open = /^---[ \t]*\n/.exec(normalized);
  if (!open) return { status: "missing", body: normalized, bodyStartLine: 1 };
  const rest = normalized.slice(open[0].length);
  const close = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(rest);
  if (!close) return { status: "missing", body: normalized, bodyStartLine: 1 };
  const body = rest.slice(close.index + close[0].length);
  const bodyStartLine = normalized.slice(0, normalized.length - body.length).split("\n").length;
  let data;
  try {
    data = parseYaml(rest.slice(0, close.index));
  } catch (error) {
    return { status: "invalid", error, body, bodyStartLine };
  }
  if (data === null || data === undefined) {
    return { status: "empty", body, bodyStartLine };
  }
  if (typeof data !== "object" || Array.isArray(data) || data instanceof Date) {
    return { status: "non-mapping", body, bodyStartLine };
  }
  return { status: "ok", data, body, bodyStartLine };
}

function walk(node, visit, ancestors = []) {
  visit(node, ancestors);
  for (const child of node.children ?? []) walk(child, visit, [...ancestors, node]);
}

function lineOf(node, bodyStartLine) {
  return bodyStartLine + (node.position?.start.line ?? 1) - 1;
}

function inlineText(node) {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  if (node.type === "break" || node.type === "html") return "";
  return (node.children ?? []).map(inlineText).join("");
}

function normalizeIdentifier(identifier) {
  return identifier.toLowerCase().replace(/\s+/g, " ").trim();
}

function linkUrl(node, definitions) {
  if (node.type === "link") return node.url;
  if (node.type === "linkReference") return definitions.get(normalizeIdentifier(node.identifier)) ?? null;
  return null;
}

function notesTarget(url) {
  return /^\/notes\/([^/)#]+)\/?/.exec(url.split(/[?#]/)[0])?.[1] ?? null;
}

function isTableDelimiter(line) {
  return line.includes("|") && line.includes("-") && /^[\s|:-]+$/.test(line);
}

function collectTableLines(tree, bodyLines) {
  const lines = new Set();
  walk(tree, (node) => {
    if (node.type !== "paragraph" || !node.position) return;
    const start = node.position.start.line;
    if (!(bodyLines[start - 1] ?? "").includes("|") || !isTableDelimiter(bodyLines[start] ?? "")) return;
    for (let line = start; line <= node.position.end.line; line++) lines.add(line);
  });
  return lines;
}

function isImageOnlyParagraph(node) {
  const meaningful = (node.children ?? []).filter((child) => child.type !== "text" || child.value.trim() !== "");
  return meaningful.length > 0 && meaningful.every((child) => child.type === "image" || child.type === "imageReference");
}

function collectDefinitions(tree) {
  const definitions = new Map();
  walk(tree, (node) => {
    if (node.type === "definition") definitions.set(normalizeIdentifier(node.identifier), node.url);
  });
  return definitions;
}

function collectParagraphs(tree, bodyLines, bodyStartLine, tableLines) {
  const paragraphs = [];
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

function collectSeries(tree, definitions, bodyStartLine) {
  const items = new Map();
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

function charCount(text) {
  return text.replace(/[A-Za-z0-9_.+-]+/g, "x").replace(/\s/g, "").length;
}

function sentencesOf(text) {
  const sentences = [];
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

function lintPost(file, publishedSlugs) {
  const findings = [];
  const report = (severity, line, rule, message) => findings.push({ file, severity, line, rule, message });
  const text = readFileSync(file, "utf8");
  const name = basename(file);
  const { status, data, error, body, bodyStartLine } = splitFrontmatter(text);

  if (status === "invalid") {
    report("error", 1, "frontmatter", `invalid YAML frontmatter: ${error.message}`);
    return findings;
  }
  if (status === "missing") {
    report("error", 1, "frontmatter", "missing YAML frontmatter block");
    return findings;
  }
  if (status === "empty") {
    report("error", 1, "frontmatter", "frontmatter is empty");
    return findings;
  }
  if (status === "non-mapping") {
    report("error", 1, "frontmatter", "frontmatter must be a YAML mapping");
    return findings;
  }
  const fileMatch = name.match(FILENAME);
  if (!fileMatch) report("error", 1, "filename", `expected posts/<YYYY-MM-DD>-<slug>.md, got ${name}`);

  const title = typeof data.title === "string" && data.title.trim() ? data.title : null;
  const slug = typeof data.slug === "string" && data.slug.trim() ? data.slug.trim() : null;
  if (!title) report("error", 2, "frontmatter", "missing title");
  if (!slug) report("error", 2, "frontmatter", "missing slug");
  else if (fileMatch && slug !== fileMatch[2]) report("error", 2, "frontmatter", `slug "${slug}" does not match filename slug "${fileMatch[2]}"`);
  if (data.language !== "zh-CN") report("error", 2, "frontmatter", `language must be zh-CN, got ${data.language ?? "nothing"}`);
  if (typeof data.description !== "string" || !data.description.trim()) report("error", 2, "frontmatter", "description must be a non-empty string");
  if (!Array.isArray(data.tags) || data.tags.length === 0 || !data.tags.every((tag) => typeof tag === "string" && tag.trim() !== "")) {
    report("error", 2, "frontmatter", "tags must be a non-empty YAML list of strings");
  }

  for (const word of BANNED_TITLE_WORDS) {
    if (title?.includes(word)) report("error", 2, "title-banned-word", `title contains 「${word}」 (WRITING.md §2)`);
  }

  const tree = markdown.parse(body);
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
  if (!seriesItems.has("上文")) {
    report("error", lastLine, "series-links", "ending lacks the 「上文」 item (BRIEF.md §2)");
  }
  for (const label of ["下文", "旁支"]) {
    const item = seriesItems.get(label);
    if (item && !item.linked) {
      report("error", item.line, "series-links", `「${label}」 names no /notes/<slug>/ link; point it at a published post or drop it until one exists`);
    }
  }
  const missing = SERIES_LABELS.filter((label) => !seriesItems.has(label));
  if (seriesItems.has("上文") && missing.length) {
    report("warning", seriesItems.get("上文").line, "series-links", `ending lacks ${missing.map((l) => `「${l}」`).join("")}; only a series-first post may, and it must be backfilled when the next post publishes`);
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
    if (node.type !== "heading" || node.depth < 2) return;
    if (/[？?]$/.test(inlineText(node).trimEnd())) {
      report("warning", lineOf(node, bodyStartLine), "question-heading", "heading is a question; name what the section covers (WRITING.md §4)");
    }
  });

  const seenWarnings = new Set();
  const addOnce = (line, rule, message) => {
    const key = `${line}\0${rule}\0${message}`;
    if (seenWarnings.has(key)) return;
    seenWarnings.add(key);
    report("warning", line, rule, message);
  };
  const lineTexts = new Map();
  walk(tree, (node, ancestors) => {
    if (node.type !== "text" || !node.position) return;
    const inHeading = ancestors.some(({ type }) => type === "heading");
    node.value.split("\n").forEach((segment, index) => {
      const relativeLine = node.position.start.line + index;
      const entry = lineTexts.get(relativeLine) ?? { text: "", inHeading: false };
      entry.text += segment;
      entry.inHeading ||= inHeading;
      lineTexts.set(relativeLine, entry);
    });
  });
  const intensifierHits = [];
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

function format({ file, severity, line, rule, message }) {
  const path = relative(repoRoot, file).replaceAll("\\", "/");
  if (process.env.GITHUB_ACTIONS === "true") return `::${severity} file=${path},line=${line},title=${rule}::${message}`;
  return `${path}:${line}: ${severity} ${rule}: ${message}`;
}

function main() {
  const allPosts = listPosts();
  const publishedSlugs = new Set(allPosts.map((file) => basename(file).match(FILENAME)?.[2]).filter(Boolean));
  const targets = process.argv.length > 2 ? process.argv.slice(2).map((arg) => resolve(arg)) : allPosts;
  const findings = targets.flatMap((file) => lintPost(file, publishedSlugs));
  for (const finding of findings) console.log(format(finding));
  const errors = findings.filter((f) => f.severity === "error").length;
  console.log(`lint-posts: ${targets.length} post(s), ${errors} error(s), ${findings.length - errors} warning(s)`);
  process.exitCode = errors ? 1 : 0;
}

export { lintPost };

function canonicalPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

if (process.argv[1] && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))) main();
