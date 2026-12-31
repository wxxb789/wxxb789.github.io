import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test } from "bun:test";
import { lintPost } from "./lint-posts.ts";
import type { LintFinding } from "./lint-posts.ts";

const PUBLISHED = new Set(["fixture-note", "previous-note", "next-note", "side-note"]);
const PARAGRAPH = "这一段正文用来说明解析器如何检查链接与标题，读起来没有额外的提醒，长度也落在段落上限之内。";
const ENDING = [
  "- 上文：[前一篇](/notes/previous-note/)",
  "- 下文：[后一篇](/notes/next-note/)",
  "- 旁支：[旁支](/notes/side-note/)",
].join("\n");
const scratch = mkdtempSync(join(tmpdir(), "lint-posts-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

interface FieldOverrides {
  title?: string;
  slug?: string;
  language?: string;
  description?: string;
  tags?: string;
}

function fields(overrides: FieldOverrides = {}): string {
  const values = {
    title: 'title: "测试标题"',
    slug: "slug: fixture-note",
    language: "language: zh-CN",
    description: 'description: "一句描述"',
    tags: "tags:\n  - 说明",
    ...overrides,
  };
  return Object.values(values).join("\n");
}

function writePost(name: string, frontmatter: string, body: string): { file: string; firstBodyLine: number } {
  const file = join(scratch, name);
  writeFileSync(file, `---\n${frontmatter}\n---\n\n${body}\n`);
  return { file, firstBodyLine: frontmatter.split("\n").length + 4 };
}

function lint(file: string): LintFinding[] {
  return lintPost(file, PUBLISHED);
}

function rules(findings: readonly LintFinding[], rule: string): LintFinding[] {
  return findings.filter((finding) => finding.rule === rule);
}

test("accepts block-style and flow-style tags", () => {
  const block = writePost("2026-12-10-fixture-note.md", fields(), `${PARAGRAPH}\n${ENDING}`);
  assert.deepEqual(rules(lint(block.file), "frontmatter"), []);

  const flow = writePost(
    "2026-12-10-fixture-note.md",
    fields({ tags: "tags: [agent, 工程实践]" }),
    `${PARAGRAPH}\n${ENDING}`,
  );
  assert.deepEqual(rules(lint(flow.file), "frontmatter"), []);
});

test("accepts quoted, escaped-newline and block-scalar descriptions", () => {
  const quoted = writePost(
    "2026-12-10-fixture-note.md",
    fields({ description: 'description: "包含：冒号的描述"' }),
    `${PARAGRAPH}\n${ENDING}`,
  );
  assert.deepEqual(rules(lint(quoted.file), "frontmatter"), []);

  const escaped = writePost(
    "2026-12-10-fixture-note.md",
    fields({ description: 'description: "第一行\\n第二行"' }),
    `${PARAGRAPH}\n${ENDING}`,
  );
  assert.deepEqual(rules(lint(escaped.file), "frontmatter"), []);

  const block = writePost(
    "2026-12-10-fixture-note.md",
    fields({ description: "description: |-\n  第一行\n  第二行" }),
    `${PARAGRAPH}\n${ENDING}`,
  );
  assert.deepEqual(rules(lint(block.file), "frontmatter"), []);
});

test("does not flag links or headings inside code", () => {
  const body = [
    "```markdown",
    "## 围栏里的标题？",
    "[围栏里的链接](/notes/missing-note/)",
    "```",
    "",
    "`[行内代码链接](/notes/missing-note/)`",
    "",
    PARAGRAPH,
    ENDING,
  ].join("\n");
  const { file } = writePost("2026-12-10-fixture-note.md", fields(), body);
  const findings = lint(file);
  assert.deepEqual(rules(findings, "internal-link"), []);
  assert.deepEqual(rules(findings, "question-heading"), []);
});

test("flags a prose link and a heading question on their own lines", () => {
  const body = [`## 这一节讲什么？`, "", `${PARAGRAPH} [指向不存在的文章](/notes/missing-note/)。`, ENDING].join("\n");
  const { file, firstBodyLine } = writePost("2026-12-10-fixture-note.md", fields(), body);
  const findings = lint(file);
  const links = rules(findings, "internal-link");
  const headings = rules(findings, "question-heading");
  assert.equal(links.length, 1);
  assert.equal(links[0]?.line, firstBodyLine + 2);
  assert.match(links[0]?.message ?? "", /\/notes\/missing-note\//);
  assert.equal(headings.length, 1);
  assert.equal(headings[0]?.line, firstBodyLine);
});

test("resolves reference links before checking their target", () => {
  const body = [
    `${PARAGRAPH} [引用式链接][missing] 与 [已有的引用][existing]。`,
    "",
    "[missing]: /notes/missing-note/",
    "[existing]: /notes/previous-note/",
    ENDING,
  ].join("\n");
  const { file, firstBodyLine } = writePost("2026-12-10-fixture-note.md", fields(), body);
  const findings = lint(file);
  const links = rules(findings, "internal-link");
  assert.equal(links.length, 1);
  assert.equal(links[0]?.line, firstBodyLine);
  assert.match(links[0]?.message ?? "", /missing-note/);
});

test("ignores query strings and fragments when matching /notes/ targets", () => {
  const body = [
    `${PARAGRAPH} [已有查询](/notes/previous-note?x=1) 与 [已有锚点](/notes/previous-note#part)。`,
    "",
    "[缺失查询](/notes/missing-note?x=1) 与 [缺失锚点](/notes/missing-note#part)。",
    ENDING,
  ].join("\n");
  const { file } = writePost("2026-12-10-fixture-note.md", fields(), body);
  const links = rules(lint(file), "internal-link");
  assert.equal(links.length, 2);
  assert.ok(links.every((finding) => /missing-note/.test(finding.message)));
});

test("allows a standalone dialogue line and a standalone image", () => {
  const body = ["「Claude 最近两天怎么这么卡。」", "", "![图示](/images/diagram.png)", "", PARAGRAPH, ENDING].join("\n");
  const { file } = writePost("2026-12-10-fixture-note.md", fields(), body);
  const findings = lint(file);
  assert.deepEqual(findings.filter((finding) => finding.rule === "punch-paragraph"), []);
  assert.deepEqual(rules(findings, "paragraph-length"), []);
});

test("finds words split by inline emphasis", () => {
  const body = ["本**质**上这是一次测试。", "", PARAGRAPH, ENDING].join("\n");
  const { file } = writePost("2026-12-10-fixture-note.md", fields(), body);
  const hits = rules(lint(file), "escalation-word");
  assert.equal(hits.length, 1);
  assert.match(hits[0]?.message ?? "", /本质上/);
});

test("skips non-leading-pipe tables", () => {
  const body = ["列一 | 列二", "--- | ---", "真相 | 必须", "", PARAGRAPH, ENDING].join("\n");
  const { file } = writePost("2026-12-10-fixture-note.md", fields(), body);
  const findings = lint(file);
  assert.deepEqual(rules(findings, "drama-word"), []);
  assert.deepEqual(rules(findings, "intensifier"), []);
  assert.deepEqual(rules(findings, "paragraph-length"), []);
});

test("detects an opener split across inline elements", () => {
  const body = ["**事实上**，第一段用连接词开头。", "", "此外，第二段也用连接词开头。", "", PARAGRAPH, ENDING].join("\n");
  const { file } = writePost("2026-12-10-fixture-note.md", fields(), body);
  assert.equal(rules(lint(file), "paragraph-opener").length, 2);
});

test("catches missing and malformed frontmatter fields", () => {
  const frontmatter = [
    'title: ""',
    "slug: different-slug",
    "language: en",
    'description: ""',
    "tags: agent",
  ].join("\n");
  const { file } = writePost("2026-12-10-fixture-note.md", frontmatter, `${PARAGRAPH}\n${ENDING}`);
  const findings = rules(lint(file), "frontmatter");
  assert.equal(findings.length, 5);
  assert.ok(findings.some((finding) => finding.message === "missing title"));
  assert.ok(findings.some((finding) => finding.message.includes('slug "different-slug"')));
  assert.ok(findings.some((finding) => finding.message.includes("language must be zh-CN")));
  assert.ok(findings.some((finding) => finding.message.includes("description must be a non-empty string")));
  assert.ok(findings.some((finding) => finding.message.includes("tags must be a non-empty YAML list")));

  const numericTags = writePost(
    "2026-12-10-fixture-note.md",
    fields({ tags: "tags: [1]" }),
    `${PARAGRAPH}\n${ENDING}`,
  );
  assert.equal(rules(lint(numericTags.file), "frontmatter").length, 1);

  const emptyTags = writePost(
    "2026-12-10-fixture-note.md",
    fields({ tags: "tags: []" }),
    `${PARAGRAPH}\n${ENDING}`,
  );
  assert.equal(rules(lint(emptyTags.file), "frontmatter").length, 1);
});

test("strips a UTF-8 BOM before the frontmatter", () => {
  const file = join(scratch, "2026-12-10-fixture-note.md");
  writeFileSync(file, `\uFEFF---\n${fields()}\n---\n\n${PARAGRAPH}\n${ENDING}\n`);
  assert.deepEqual(rules(lint(file), "frontmatter"), []);
});

test("accepts ... as the frontmatter closer", () => {
  const file = join(scratch, "2026-12-10-fixture-note.md");
  writeFileSync(file, `---\n${fields()}\n...\n\n${PARAGRAPH}\n${ENDING}\n`);
  assert.deepEqual(rules(lint(file), "frontmatter"), []);
  assert.deepEqual(rules(lint(file), "series-links"), []);
});

test("distinguishes empty and non-mapping frontmatter from a missing block", () => {
  for (const block of ["", "null\n"]) {
    const file = join(scratch, "2026-12-10-fixture-note.md");
    writeFileSync(file, `---\n${block}---\n\n${PARAGRAPH}\n${ENDING}\n`);
    const findings = lint(file);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.message, "frontmatter is empty");
  }

  const nonMapping = join(scratch, "2026-12-10-fixture-note.md");
  writeFileSync(nonMapping, `---\n- agent\n- 工程实践\n---\n\n${PARAGRAPH}\n${ENDING}\n`);
  const findings = lint(nonMapping);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.message, "frontmatter must be a YAML mapping");
});

test("reports missing and invalid frontmatter blocks", () => {
  const missing = join(scratch, "2026-12-10-no-frontmatter.md");
  writeFileSync(missing, "正文没有 frontmatter。\n");
  const missingFindings = lint(missing);
  assert.equal(missingFindings.length, 1);
  assert.equal(missingFindings[0]?.rule, "frontmatter");
  assert.equal(missingFindings[0]?.message, "missing YAML frontmatter block");

  const thematicBreak = join(scratch, "2026-12-10-thematic-break.md");
  writeFileSync(thematicBreak, "---\n\n正文段落：有冒号，也有句号。\n\n---\n");
  const thematicFindings = lint(thematicBreak);
  assert.equal(thematicFindings.length, 1);
  assert.equal(thematicFindings[0]?.message, "frontmatter must be a YAML mapping");

  const invalid = writePost("2026-12-10-fixture-note.md", 'title: "unclosed', `${PARAGRAPH}\n${ENDING}`);
  const invalidFindings = rules(lint(invalid.file), "frontmatter");
  assert.equal(invalidFindings.length, 1);
  assert.match(invalidFindings[0]?.message ?? "", /invalid YAML frontmatter/);
});

test("accepts CRLF frontmatter", () => {
  const file = join(scratch, "2026-12-10-fixture-note.md");
  const text = `---\r\n${fields().replaceAll("\n", "\r\n")}\r\n---\r\n\r\n${PARAGRAPH}\r\n${ENDING.replaceAll("\n", "\r\n")}\r\n`;
  writeFileSync(file, text);
  assert.deepEqual(rules(lint(file), "frontmatter"), []);
});
