import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "bun:test";
import { parse as parseYaml } from "yaml";
import { resolveExecutable, runCli } from "./check.ts";
import type { CheckResult, CheckSpec, CheckStatus } from "./check.ts";

const HARNESS = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HARNESS);
const CHECK = join(HARNESS, "check.ts");
const scratch = mkdtempSync(join(tmpdir(), "blog-harness-test-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

interface Capture {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  out: () => string;
  err: () => string;
}

interface JsonCheck {
  id: string;
  status: string;
  detail: string;
  ms: number;
}

interface JsonReport {
  schema_version: number;
  ok: boolean;
  partial: string[];
  checks: JsonCheck[];
}

interface WorkflowStep {
  if?: unknown;
  run?: unknown;
  "continue-on-error"?: unknown;
  [key: string]: unknown;
}

interface WorkflowJob {
  if?: unknown;
  steps?: WorkflowStep[];
  "continue-on-error"?: unknown;
  [key: string]: unknown;
}

interface WorkflowDocument {
  on?: {
    pull_request?: {
      paths?: readonly unknown[];
    };
  };
  jobs?: Record<string, WorkflowJob>;
}

function runCliProcess(args: readonly string[], cwd: string) {
  return spawnSync(process.execPath, [CHECK, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  });
}

function capture(): Capture {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: (text) => {
      stderr.push(text);
    },
    out: () => stdout.join(""),
    err: () => stderr.join(""),
  };
}

function fixture(id: string, status: CheckStatus, extra: Partial<Omit<CheckResult, "status">> = {}): CheckSpec {
  return {
    id,
    title: `${id} fixture`,
    run: async () => ({ status, detail: `${id} detail`, ...extra }),
  };
}

function delayedFixture(id: string, status: CheckStatus, ms: number): CheckSpec {
  // The timing test measures runCli's real elapsed time, which fake timers cannot drive.
  return {
    id,
    title: `${id} fixture`,
    run: () =>
      new Promise<CheckResult>((done) => {
        setTimeout(() => done({ status, detail: `${id} detail` }), ms);
      }),
  };
}

function readWorkflow(name: string): WorkflowDocument {
  return parseYaml(readFileSync(join(ROOT, ".github", "workflows", name), "utf8")) as WorkflowDocument;
}

function job(document: WorkflowDocument, id: string): WorkflowJob {
  const found = document.jobs?.[id];
  assert.ok(found !== undefined, `workflow has no ${id} job`);
  return found;
}

function stepIn(document: WorkflowDocument, jobId: string, index: number): WorkflowStep {
  const found = job(document, jobId).steps?.[index];
  assert.ok(found !== undefined, `job ${jobId} has no step ${index + 1}`);
  return found;
}

function literalBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return null;
  const compact = value.replace(/\s+/g, "").toLowerCase();
  if (compact === "true" || compact === "${{true}}") return true;
  if (compact === "false" || compact === "${{false}}") return false;
  return null;
}

function isGateCommand(command: unknown): boolean {
  return typeof command === "string" && (/\bpnpm run check\b/.test(command) || /\bbun run \.harness\/check\.ts\b/.test(command));
}

function isHarnessTestCommand(command: unknown): boolean {
  return typeof command === "string" && /\bbun test\b/.test(command) && /\bcheck\.test\.ts\b/.test(command);
}

function isTypecheckCommand(command: unknown): boolean {
  return typeof command === "string" && /\btypecheck\b/.test(command);
}

function isHarnessCommand(command: unknown): boolean {
  return isGateCommand(command) || isHarnessTestCommand(command) || isTypecheckCommand(command);
}

function gateViolations(document: WorkflowDocument): string[] {
  const violations: string[] = [];
  let gateSteps = 0;
  for (const [jobId, entry] of Object.entries(document.jobs ?? {})) {
    if (literalBoolean(entry.if) === false) violations.push(`job ${jobId} is disabled`);
    const steps = entry.steps ?? [];
    const jobGateSteps = steps.filter((step) => isGateCommand(step.run));
    if (jobGateSteps.length > 0) {
      gateSteps += jobGateSteps.length;
      if (literalBoolean(entry["continue-on-error"]) === true) violations.push(`job ${jobId} ignores gate failure`);
    }
    steps.forEach((step, index) => {
      const label = `job ${jobId} step ${index + 1}`;
      if (literalBoolean(step.if) === false) violations.push(`${label} is disabled`);
      if (isHarnessCommand(step.run) && literalBoolean(step["continue-on-error"]) === true) {
        violations.push(`${label} ignores gate failure`);
      }
      if (typeof step.run === "string" && /lint-posts|node --test/.test(step.run)) {
        violations.push(`${label} restates a check`);
      }
    });
  }
  if (gateSteps === 0) violations.push("no step calls the gate");
  return violations;
}

function hasCommand(document: WorkflowDocument, predicate: (command: unknown) => boolean): boolean {
  for (const entry of Object.values(document.jobs ?? {})) {
    for (const step of entry.steps ?? []) {
      if (predicate(step.run)) return true;
    }
  }
  return false;
}

function firstGateStep(document: WorkflowDocument): WorkflowStep | null {
  for (const entry of Object.values(document.jobs ?? {})) {
    for (const step of entry.steps ?? []) {
      if (isGateCommand(step.run)) return step;
    }
  }
  return null;
}

function gateStep(document: WorkflowDocument): WorkflowStep {
  const found = firstGateStep(document);
  assert.ok(found !== null, "workflow has no gate step");
  return found;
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
  const payload = JSON.parse(stream.out()) as JsonReport;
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
    checks: [
      {
        id: "x",
        title: "x",
        run: () => {
          ran = true;
          return { status: "PASS" };
        },
      },
    ],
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
      checks: [
        {
          id: "only",
          title: "only",
          run: async () => ({ status: "SKIP", detail: "missing", executed: false }),
        },
      ],
      stdout: skipped.stdout,
      stderr: skipped.stderr,
    }),
    1,
  );
  assert.match(skipped.out(), /GATE: FAIL \(no check executed\)/);
});

test("rewrites required SKIP and BOUNDARY statuses to FAIL before reporting", async () => {
  for (const status of ["SKIP", "BOUNDARY"] as const) {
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
  const payload = JSON.parse(stream.out()) as JsonReport;
  assert.equal(payload.ok, false);
  assert.deepEqual(payload.partial, ["optional"]);
  assert.deepEqual(
    payload.checks.map((check) => [check.id, check.status]),
    [
      ["optional", "SKIP"],
      ["required", "FAIL"],
    ],
  );
  assert.match(payload.checks[1]?.detail ?? "", /^SKIP \(required\): required detail$/);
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
  const payload = JSON.parse(json.out()) as JsonReport;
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

const link = join(scratch, "repo-link");
let linkError: string | null = null;
try {
  symlinkSync(ROOT, link, process.platform === "win32" ? "junction" : "dir");
} catch (error) {
  linkError = error instanceof Error ? error.message : String(error);
  console.warn(`cannot create a directory link: ${linkError}`);
}

test.skipIf(linkError !== null)("runs when invoked through a directory symlink or junction", () => {
  const result = spawnSync(process.execPath, [join(link, ".harness", "check.ts"), "--list"], {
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

test("both workflows run the gate, the harness test, and the typecheck without restating checks", () => {
  for (const name of ["lint-pr.yml", "publish.yml"]) {
    const document = readWorkflow(name);
    assert.deepEqual(gateViolations(document), [], name);
    assert.ok(hasCommand(document, isGateCommand), `${name} runs no harness gate`);
    assert.ok(hasCommand(document, isHarnessTestCommand), `${name} runs no harness test`);
    assert.ok(hasCommand(document, isTypecheckCommand), `${name} runs no typecheck`);
  }

  const lintPr = readWorkflow("lint-pr.yml");
  assert.ok(lintPr.on?.pull_request?.paths?.includes(".harness/**"), "lint-pr.yml does not watch .harness/**");
});

test("the CI-parity guard rejects disabled jobs, disabled steps, and gate failure tolerance", () => {
  const mutations: ReadonlyArray<readonly [string, (document: WorkflowDocument) => void]> = [
    ["disabled job", (document) => void (job(document, "lint").if = false)],
    ["disabled job expression", (document) => void (job(document, "lint").if = "${{ false }}")],
    ["disabled step", (document) => void (stepIn(document, "lint", 0).if = false)],
    ["disabled step expression", (document) => void (stepIn(document, "lint", 0).if = "${{ false }}")],
    ["job continue-on-error", (document) => void (job(document, "lint")["continue-on-error"] = true)],
    ["job continue-on-error expression", (document) => void (job(document, "lint")["continue-on-error"] = "${{ true }}")],
    ["gate continue-on-error", (document) => void (gateStep(document)["continue-on-error"] = true)],
    ["gate continue-on-error expression", (document) => void (gateStep(document)["continue-on-error"] = "${{ true }}")],
    ["restated check", (document) => void (gateStep(document).run = "bun run .harness/lint-posts.mjs")],
    ["missing gate", (document) => void (gateStep(document).run = "echo skipped")],
  ];
  for (const [label, mutate] of mutations) {
    const document = readWorkflow("lint-pr.yml");
    mutate(document);
    assert.ok(gateViolations(document).length > 0, label);
  }

  const publish = readWorkflow("publish.yml");
  job(publish, "smoke").if = false;
  assert.ok(gateViolations(publish).some((message) => message.includes("smoke")), "disabled publish job");
});

test("publish.config.yaml keeps dot-directories out of exclude", () => {
  const config = parseYaml(readFileSync(join(ROOT, "publish.config.yaml"), "utf8")) as { exclude?: unknown };
  const exclude = config.exclude;
  assert.ok(Array.isArray(exclude), "exclude must be a list");
  assert.ok(exclude.length > 0, "exclude must be a non-empty list");
  const entries: unknown[] = exclude;
  const patterns = entries.filter((entry): entry is string => typeof entry === "string");
  assert.equal(patterns.length, entries.length, "every exclude entry must be a string");
  assert.ok(patterns.includes("*.md"));
  assert.ok(!patterns.includes("scripts/**"), "scripts/** matches zero files after the move");
  assert.ok(!patterns.includes(".harness/**"), ".harness/** matches zero files; dot directories are pruned");
  for (const pattern of patterns) {
    assert.ok(!pattern.startsWith("."), `dot-directory pattern matches zero files: ${pattern}`);
  }
});
