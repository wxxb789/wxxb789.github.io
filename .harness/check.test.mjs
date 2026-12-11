import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { resolveExecutable, runCli } from "./check.mjs";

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

function readWorkflow(name) {
  return parseYaml(readFileSync(join(ROOT, ".github", "workflows", name), "utf8"));
}

function literalBoolean(value) {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return null;
  const compact = value.replace(/\s+/g, "").toLowerCase();
  if (compact === "true" || compact === "${{true}}") return true;
  if (compact === "false" || compact === "${{false}}") return false;
  return null;
}

function isGateCommand(command) {
  return (
    typeof command === "string" &&
    (/\bpnpm run check\b/.test(command) || /\bnode \.harness\/check\.mjs\b/.test(command))
  );
}

function gateViolations(document) {
  const violations = [];
  let gateSteps = 0;
  for (const [jobId, job] of Object.entries(document.jobs ?? {})) {
    if (literalBoolean(job?.if) === false) violations.push(`job ${jobId} is disabled`);
    const steps = Array.isArray(job?.steps) ? job.steps : [];
    const jobGateSteps = steps.filter((step) => isGateCommand(step?.run));
    if (jobGateSteps.length > 0) {
      gateSteps += jobGateSteps.length;
      if (literalBoolean(job?.["continue-on-error"]) === true) violations.push(`job ${jobId} ignores gate failure`);
    }
    steps.forEach((step, index) => {
      const label = `job ${jobId} step ${index + 1}`;
      if (literalBoolean(step?.if) === false) violations.push(`${label} is disabled`);
      if (isGateCommand(step?.run) && literalBoolean(step?.["continue-on-error"]) === true) {
        violations.push(`${label} ignores gate failure`);
      }
      if (typeof step?.run === "string" && /lint-posts|node --test|check\.test\.mjs/.test(step.run)) {
        violations.push(`${label} restates a check`);
      }
    });
  }
  if (gateSteps === 0) violations.push("no step calls the gate");
  return violations;
}

function firstGateStep(document) {
  for (const job of Object.values(document.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      if (isGateCommand(step?.run)) return step;
    }
  }
  return null;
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

test("rewrites required SKIP and BOUNDARY statuses to FAIL before reporting", async () => {
  for (const status of ["SKIP", "BOUNDARY"]) {
    const stream = capture();
    const code = await runCli([], {
      checks: [fixture("live", "PASS"), fixture("missing", status, { executed: false })],
      stdout: stream.stdout,
      stderr: stream.stderr,
      title: "fixture",
    });
    assert.equal(code, 1, status);
    assert.match(
      stream.out(),
      new RegExp(`FAIL\\s+missing fixture \\(${status} \\(required\\): missing detail\\)`),
      status,
    );
    assert.match(stream.out(), /1 passed, 1 failed, 0 skipped/, status);
    assert.match(stream.out(), /GATE: FAIL/, status);
  }
});

test("--json reports rewritten required statuses and their original reason", async () => {
  const stream = capture();
  const code = await runCli(["--json"], {
    checks: [fixture("optional", "SKIP"), fixture("required", "SKIP", { executed: false })],
    optional: ["optional"],
    stdout: stream.stdout,
    stderr: stream.stderr,
  });
  assert.equal(code, 1);
  const payload = JSON.parse(stream.out());
  assert.equal(payload.ok, false);
  assert.deepEqual(payload.partial, ["optional"]);
  assert.deepEqual(
    payload.checks.map((check) => [check.id, check.status]),
    [
      ["optional", "SKIP"],
      ["required", "FAIL"],
    ],
  );
  assert.match(payload.checks[1].detail, /^SKIP \(required\): required detail$/);
});

test("zero executed checks fail closed even when every check is optional", async () => {
  const human = capture();
  const code = await runCli([], {
    checks: [fixture("optional", "SKIP", { executed: false })],
    optional: ["optional"],
    stdout: human.stdout,
    stderr: human.stderr,
  });
  assert.equal(code, 1);
  assert.match(human.out(), /0 passed, 0 failed, 1 skipped/);
  assert.match(human.out(), /GATE: FAIL \(no check executed\)/);

  const json = capture();
  assert.equal(
    await runCli(["--json"], {
      checks: [fixture("optional", "SKIP", { executed: false })],
      optional: ["optional"],
      stdout: json.stdout,
      stderr: json.stderr,
    }),
    1,
  );
  const payload = JSON.parse(json.out());
  assert.equal(payload.ok, false);
  assert.deepEqual(payload.partial, ["optional"]);
});

test("an optional check that fails still fails the gate", async () => {
  const stream = capture();
  const code = await runCli([], {
    checks: [fixture("optional", "FAIL")],
    optional: ["optional"],
    stdout: stream.stdout,
    stderr: stream.stderr,
  });
  assert.equal(code, 1);
  assert.match(stream.out(), /GATE: FAIL/);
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

test("resolves executables with case-insensitive Windows env names and explicit paths", () => {
  const dir = join(scratch, "executables");
  mkdirSync(dir, { recursive: true });
  const viaPath = join(dir, "fake-tool.exe");
  writeFileSync(viaPath, "");

  assert.equal(
    resolveExecutable("fake-tool", { env: { Path: dir, pathext: ".exe" }, platform: "win32" }),
    realpathSync.native(viaPath),
  );
  assert.equal(
    resolveExecutable("fake-tool.exe", { env: { PATH: dir, PATHEXT: ".cmd" }, platform: "win32" }),
    realpathSync.native(viaPath),
  );

  const shim = join(dir, "shim-tool");
  const cmd = join(dir, "shim-tool.cmd");
  const shimExe = join(dir, "shim-tool.exe");
  writeFileSync(shim, "");
  writeFileSync(cmd, "");
  writeFileSync(shimExe, "");
  assert.equal(
    resolveExecutable("shim-tool", { env: { Path: dir, PATHEXT: ".cmd;.exe" }, platform: "win32" }),
    realpathSync.native(cmd),
    "a Windows lookup must prefer the PATHEXT entry over the extensionless shim",
  );

  const quoted = join(dir, "quoted-tool.exe");
  writeFileSync(quoted, "");
  assert.equal(
    resolveExecutable("quoted-tool", { env: { Path: `"${dir}"`, PATHEXT: ".exe" }, platform: "win32" }),
    realpathSync.native(quoted),
    "surrounding quotes around a PATH entry must be stripped",
  );

  const direct = join(dir, "direct-tool.exe");
  writeFileSync(direct, "");
  assert.equal(resolveExecutable(direct, { env: {}, platform: "win32" }), realpathSync.native(direct));
  assert.equal(resolveExecutable("absent-tool", { env: { Path: dir }, platform: "win32" }), null);
});

test("runs when invoked through a directory symlink or junction", (t) => {
  const link = join(scratch, "repo-link");
  try {
    symlinkSync(ROOT, link, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    t.skip(`cannot create a directory link: ${error.code ?? error.message}`);
    return;
  }
  const result = spawnSync(process.execPath, [join(link, ".harness", "check.mjs"), "--list"], {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^lint-posts\t/);

  const lint = spawnSync(process.execPath, [join(link, ".harness", "lint-posts.mjs")], {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(lint.status, 0, lint.stderr);
  assert.match(lint.stdout, /^lint-posts: /m);
});

test("both workflows call the single enabled harness gate without restating checks", () => {
  for (const name of ["lint-pr.yml", "publish.yml"]) {
    assert.deepEqual(gateViolations(readWorkflow(name)), [], name);
  }

  const lintPr = readWorkflow("lint-pr.yml");
  assert.ok(lintPr.on?.pull_request?.paths?.includes(".harness/**"), "lint-pr.yml does not watch .harness/**");
});

test("the CI-parity guard rejects disabled jobs, disabled steps, and gate failure tolerance", () => {
  const mutations = [
    ["disabled job", (document) => (document.jobs.lint.if = false)],
    ["disabled job expression", (document) => (document.jobs.lint.if = "${{ false }}")],
    ["disabled step", (document) => (document.jobs.lint.steps[0].if = false)],
    ["disabled step expression", (document) => (document.jobs.lint.steps[0].if = "${{ false }}")],
    ["job continue-on-error", (document) => (document.jobs.lint["continue-on-error"] = true)],
    ["job continue-on-error expression", (document) => (document.jobs.lint["continue-on-error"] = "${{ true }}")],
    ["gate continue-on-error", (document) => (firstGateStep(document)["continue-on-error"] = true)],
    [
      "gate continue-on-error expression",
      (document) => (firstGateStep(document)["continue-on-error"] = "${{ true }}"),
    ],
    ["restated check", (document) => (firstGateStep(document).run = "node --test .harness/check.test.mjs")],
    ["missing gate", (document) => (firstGateStep(document).run = "echo skipped")],
  ];
  for (const [label, mutate] of mutations) {
    const document = readWorkflow("lint-pr.yml");
    mutate(document);
    assert.ok(gateViolations(document).length > 0, label);
  }

  const publish = readWorkflow("publish.yml");
  publish.jobs.smoke.if = false;
  assert.ok(gateViolations(publish).some((message) => message.includes("smoke")), "disabled publish job");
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
