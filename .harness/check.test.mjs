import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { runCli } from "./check.mjs";

const HARNESS = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HARNESS);
const CHECK = join(HARNESS, "check.mjs");
const scratch = mkdtempSync(join(tmpdir(), "blog-harness-test-"));

after(() => rmSync(scratch, { recursive: true, force: true }));

function runCliProcess(args, cwd) {
  return spawnSync(process.execPath, [CHECK, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  });
}

function capture() {
  const stdout = [];
  const stderr = [];
  return {
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    out: () => stdout.join(""),
    err: () => stderr.join(""),
  };
}

function fixture(id, status, extra = {}) {
  return {
    id,
    title: `${id} fixture`,
    run: async () => ({ status, detail: `${id} detail`, ...extra }),
  };
}

function delayedFixture(id, status, ms) {
  return {
    id,
    title: `${id} fixture`,
    run: () => new Promise((done) => setTimeout(() => done({ status, detail: `${id} detail` }), ms)),
  };
}

function workflowRuns(document) {
  const runs = [];
  for (const job of Object.values(document.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      if (typeof step?.run === "string") runs.push(step.run);
    }
  }
  return runs;
}

test("resolves the repo root from its own file in any cwd", () => {
  const expected = ["lint-posts", "self-test", "eol"];
  for (const cwd of [ROOT, HARNESS, tmpdir()]) {
    const result = runCliProcess(["--list"], cwd);
    assert.equal(result.status, 0, `${cwd}: ${result.stderr}`);
    assert.deepEqual(
      result.stdout
        .trim()
        .split("\n")
        .map((line) => line.split("\t")[0]),
      expected,
      cwd,
    );
    assert.doesNotMatch(result.stdout, /GATE:/);
  }
});

test("--json emits one schema-versioned object and fails on a required failure", async () => {
  const stream = capture();
  const code = await runCli(["--json"], {
    checks: [
      fixture("lint-posts", "PASS"),
      fixture("self-test", "FAIL", { lines: ["boom"] }),
      fixture("eol", "SKIP"),
    ],
    stdout: stream.stdout,
    stderr: stream.stderr,
    title: "fixture harness",
  });
  assert.equal(code, 1);
  assert.equal(stream.err(), "");
  const payload = JSON.parse(stream.out());
  assert.equal(payload.schema_version, 1);
  assert.equal(payload.ok, false);
  assert.deepEqual(payload.partial, []);
  assert.deepEqual(
    payload.checks.map((check) => check.id),
    ["lint-posts", "self-test", "eol"],
  );
  for (const check of payload.checks) {
    assert.ok(["PASS", "FAIL", "SKIP", "BOUNDARY"].includes(check.status), check.status);
    assert.equal(typeof check.detail, "string");
    assert.equal(typeof check.ms, "number");
    assert.ok(check.ms >= 0);
  }
  assert.doesNotMatch(stream.out(), /GATE:/);
});

test("rejects unknown arguments with usage and exit 2, running nothing", async () => {
  let ran = false;
  const stream = capture();
  const code = await runCli(["--unknown"], {
    checks: [{ id: "x", title: "x", run: () => ((ran = true), { status: "PASS" }) }],
    stdout: stream.stdout,
    stderr: stream.stderr,
  });
  assert.equal(code, 2);
  assert.equal(ran, false);
  assert.equal(stream.out(), "");
  assert.match(stream.err(), /usage:/);
});

test("rejects --list combined with --json", async () => {
  const stream = capture();
  assert.equal(await runCli(["--list", "--json"], { stdout: stream.stdout, stderr: stream.stderr }), 2);
  assert.match(stream.err(), /cannot be combined/);
});

test("accepts the -- separator that pnpm run forwards", async () => {
  const stream = capture();
  assert.equal(await runCli(["--", "--list"], { stdout: stream.stdout, stderr: stream.stderr }), 0);
  assert.match(stream.out(), /^lint-posts\t/);
});

test("zero checks and zero executed checks fail", async () => {
  const zero = capture();
  assert.equal(await runCli([], { checks: [], stdout: zero.stdout, stderr: zero.stderr }), 1);
  assert.match(zero.out(), /GATE: FAIL \(no check executed\)/);

  const skipped = capture();
  assert.equal(
    await runCli([], {
      checks: [{ id: "only", title: "only", run: async () => ({ status: "SKIP", detail: "missing", executed: false }) }],
      stdout: skipped.stdout,
      stderr: skipped.stderr,
    }),
    1,
  );
  assert.match(skipped.out(), /GATE: FAIL \(no check executed\)/);
});

test("human report prints slowest-first timing and a partial gate", async () => {
  const stream = capture();
  const code = await runCli([], {
    checks: [delayedFixture("fast", "PASS", 1), delayedFixture("slow", "PASS", 40), fixture("optional", "SKIP")],
    optional: ["optional"],
    stdout: stream.stdout,
    stderr: stream.stderr,
  });
  assert.equal(code, 0);
  const output = stream.out();
  const timing = output.slice(output.indexOf("Timing (slowest first):"));
  assert.ok(timing.indexOf("slow") < timing.indexOf("fast"), timing);
  assert.match(output, /GATE: PASS \(partial: optional\)/);
});

test("a failing check bounds its printed output", async () => {
  const stream = capture();
  await runCli([], {
    checks: [fixture("noisy", "FAIL", { lines: Array.from({ length: 50 }, (_, index) => `line ${index}`) })],
    stdout: stream.stdout,
    stderr: stream.stderr,
  });
  const printed = stream.out().split("\n").filter((line) => line.startsWith("  line "));
  assert.equal(printed.length, 20);
  assert.match(stream.out(), /30 more line\(s\)/);
});

test("lint-posts fails a post with no frontmatter", () => {
  const file = join(scratch, "2026-12-10-broken.md");
  writeFileSync(file, "正文没有 frontmatter。\n");
  const result = spawnSync(process.execPath, [join(HARNESS, "lint-posts.mjs"), file], {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /missing YAML frontmatter block/);
});

test("both workflows call the single harness gate without restating checks", () => {
  for (const name of ["lint-pr.yml", "publish.yml"]) {
    const document = parseYaml(readFileSync(join(ROOT, ".github", "workflows", name), "utf8"));
    const runs = workflowRuns(document);
    assert.ok(
      runs.some((command) => /\bpnpm run check\b/.test(command) || /\bnode \.harness\/check\.mjs\b/.test(command)),
      `${name} does not call the gate`,
    );
    for (const command of runs) {
      assert.doesNotMatch(command, /lint-posts|node --test|check\.test\.mjs/, `${name} restates a check: ${command}`);
    }
  }

  const lintPr = parseYaml(readFileSync(join(ROOT, ".github", "workflows", "lint-pr.yml"), "utf8"));
  assert.ok(lintPr.on?.pull_request?.paths?.includes(".harness/**"), "lint-pr.yml does not watch .harness/**");
});

test("publish.config.yaml keeps dot-directories out of exclude", () => {
  const config = parseYaml(readFileSync(join(ROOT, "publish.config.yaml"), "utf8"));
  const exclude = config.exclude;
  assert.ok(Array.isArray(exclude) && exclude.length > 0, "exclude must be a non-empty list");
  assert.ok(exclude.includes("*.md"));
  assert.ok(!exclude.includes("scripts/**"), "scripts/** matches zero files after the move");
  assert.ok(!exclude.includes(".harness/**"), ".harness/** matches zero files; dot directories are pruned");
  for (const pattern of exclude) {
    assert.equal(typeof pattern, "string");
    assert.ok(!pattern.startsWith("."), `dot-directory pattern matches zero files: ${pattern}`);
  }
});
