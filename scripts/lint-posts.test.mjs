import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { lintPost } from "./lint-posts.mjs";

const PUBLISHED = new Set(["fixture-note", "previous-note", "next-note", "side-note"]);
const PARAGRAPH = "这一段正文用来说明解析器如何检查链接与标题，读起来没有额外的提醒，长度也落在段落上限之内。";
const ENDING = [
  "- 上文：[前一篇](/notes/previous-note/)",
  "- 下文：[后一篇](/notes/next-note/)",
  "- 旁支：[旁支](/notes/side-note/)",
].join("\n");
const scratch = mkdtempSync(join(tmpdir(), "lint-posts-"));

after(() => rmSync(scratch, { recursive: true, force: true }));

function fields(overrides = {}) {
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

function writePost(name, frontmatter, body) {
  const file = join(scratch, name);
  writeFileSync(file, `---\n${frontmatter}\n---\n\n${body}\n`);
  return { file, firstBodyLine: frontmatter.split("\n").length + 4 };
}

function lint(file) {
  return lintPost(file, PUBLISHED);
}

function rules(findings, rule) {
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
  assert.equal(links[0].line, firstBodyLine + 2);
  assert.match(links[0].message, /\/notes\/missing-note\//);
  assert.equal(headings.length, 1);
  assert.equal(headings[0].line, firstBodyLine);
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
  assert.equal(links[0].line, firstBodyLine);
  assert.match(links[0].message, /missing-note/);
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

test("reports missing and invalid frontmatter blocks", () => {
  const missing = join(scratch, "2026-12-10-no-frontmatter.md");
  writeFileSync(missing, "正文没有 frontmatter。\n");
  const missingFindings = lint(missing);
  assert.equal(missingFindings.length, 1);
  assert.equal(missingFindings[0].rule, "frontmatter");
  assert.equal(missingFindings[0].message, "missing YAML frontmatter block");

  const thematicBreak = join(scratch, "2026-12-10-thematic-break.md");
  writeFileSync(thematicBreak, "---\n\n正文段落：有冒号，也有句号。\n\n---\n");
  const thematicFindings = lint(thematicBreak);
  assert.equal(thematicFindings.length, 1);
  assert.equal(thematicFindings[0].message, "missing YAML frontmatter block");

  const invalid = writePost("2026-12-10-fixture-note.md", 'title: "unclosed', `${PARAGRAPH}\n${ENDING}`);
  const invalidFindings = rules(lint(invalid.file), "frontmatter");
  assert.equal(invalidFindings.length, 1);
  assert.match(invalidFindings[0].message, /invalid YAML frontmatter/);
});

test("accepts CRLF frontmatter", () => {
  const file = join(scratch, "2026-12-10-fixture-note.md");
  const text = `---\r\n${fields().replaceAll("\n", "\r\n")}\r\n---\r\n\r\n${PARAGRAPH}\r\n${ENDING.replaceAll("\n", "\r\n")}\r\n`;
  writeFileSync(file, text);
  assert.deepEqual(rules(lint(file), "frontmatter"), []);
});
