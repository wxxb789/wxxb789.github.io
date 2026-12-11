import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "bun:test";
import {
  checkLockfiles,
  evaluateEolOutput,
  gitleaksCheck,
  resolveExecutable,
  runCli,
  runProcess,
  typecheckCheck,
} from "./check.ts";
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
  uses?: unknown;
  with?: Record<string, unknown>;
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

const SHA_PINNED_USES = /^[^@\s]+@[0-9a-f]{40}$/;

function runCliProcess(args: readonly string[], cwd: string) {
  const result = Bun.spawnSync([process.execPath, CHECK, ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  return {
    status: result.exitCode,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8"),
  };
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
  // Measures runCli's real performance.now() timing order, which fake timers cannot drive.
  return {
    id,
    title: `${id} fixture`,
    run: () => {
      const { promise, resolve } = Promise.withResolvers<CheckResult>();
      setTimeout(() => resolve({ status, detail: `${id} detail` }), ms);
      return promise;
    },
  };
}

function readWorkflow(name: string): WorkflowDocument {
  return Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", name), "utf8")) as WorkflowDocument;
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
      if (isGateCommand(step.run) && literalBoolean(step["continue-on-error"]) === true) {
        violations.push(`${label} ignores gate failure`);
      }
      if (typeof step.run === "string" && /lint-posts|node --test|\bbun test\b|\btypecheck\b|\btsc\b/.test(step.run)) {
        violations.push(`${label} restates a check outside the gate`);
      }
      if (typeof step.uses === "string") {
        if (!SHA_PINNED_USES.test(step.uses)) {
          violations.push(`${label} uses unpinned action ${step.uses}`);
        }
        if (step.uses.startsWith("oven-sh/setup-bun@")) {
          const version = step.with?.["bun-version"];
          if (typeof version !== "string" || version.trim() === "" || version === "latest") {
            violations.push(`${label} must pin an explicit bun-version (got ${String(version)})`);
          }
        }
      }
    });
  }
  if (gateSteps === 0) violations.push("no step calls the gate");
  if (gateSteps > 1) violations.push(`expected 1 gate step, found ${gateSteps}`);
  return violations;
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
  const expected = ["lint-posts", "typecheck", "self-test", "eol", "lockfile-hygiene", "gitleaks"];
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

test("zero checks and implicit SKIP/BOUNDARY without executed:false fail closed (P0-4)", async () => {
  const zero = capture();
  assert.equal(await runCli([], { checks: [], stdout: zero.stdout, stderr: zero.stderr }), 1);
  assert.match(zero.out(), /GATE: FAIL \(no check executed\)/);

  for (const status of ["SKIP", "BOUNDARY"] as const) {
    const human = capture();
    assert.equal(
      await runCli([], {
        checks: [fixture("optional", status)],
        optional: ["optional"],
        stdout: human.stdout,
        stderr: human.stderr,
      }),
      1,
      status,
    );
    assert.match(human.out(), /0 passed, 0 failed, 1 skipped/, status);
    assert.match(human.out(), /GATE: FAIL \(no check executed\)/, status);

    const json = capture();
    assert.equal(
      await runCli(["--json"], {
        checks: [fixture("optional", status)],
        optional: ["optional"],
        stdout: json.stdout,
        stderr: json.stderr,
      }),
      1,
      status,
    );
    const payload = JSON.parse(json.out()) as JsonReport;
    assert.equal(payload.ok, false, status);
    assert.deepEqual(payload.partial, ["optional"], status);
  }
});

test("evaluateEolOutput fails closed on 0 tracked files and on CRLF/mixed entries (P0-5)", () => {
  for (const empty of ["", "\n", "   \n\n"]) {
    const result = evaluateEolOutput(empty);
    assert.equal(result.status, "FAIL");
    assert.match(result.detail ?? "", /0 tracked files/);
  }

  const bad = evaluateEolOutput("i/lf    w/lf    attr/text\tREADME.md\ni/crlf  w/crlf  attr/text\tposts/a.md\n");
  assert.equal(bad.status, "FAIL");
  assert.match(bad.detail ?? "", /1 tracked file/);
  assert.ok(bad.lines?.some((line) => line.includes("posts/a.md (i/crlf)")));

  const good = evaluateEolOutput("i/lf    w/lf    attr/text\tREADME.md\ni/lf    w/lf    attr/text\tpackage.json\n");
  assert.equal(good.status, "PASS");
  assert.match(good.detail ?? "", /2 tracked files/);
});

test("rewrites required SKIP and BOUNDARY statuses to FAIL before reporting", async () => {
  for (const status of ["SKIP", "BOUNDARY"] as const) {
    const stream = capture();
    const code = await runCli([], {
      checks: [fixture("live", "PASS"), fixture("missing", status)],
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
    checks: [fixture("optional", "SKIP"), fixture("required", "SKIP")],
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

test("checkLockfiles fails on missing lockfile, corporate mirrors, non-npmjs tarballs, and sha1 hashes", () => {
  const emptyDir = join(scratch, "lock-empty");
  mkdirSync(emptyDir, { recursive: true });
  assert.equal(checkLockfiles(emptyDir).status, "FAIL");

  const badDir = join(scratch, "lock-bad");
  mkdirSync(badDir, { recursive: true });
  writeFileSync(
    join(badDir, "pnpm-lock.yaml"),
    [
      "packages:",
      "  foo@1.0.0:",
      "    resolution: {integrity: sha1-tbcaJaTRavokglkt36YvzMYLx9E=}",
      "    tarball: https://pkgs.dev.azure.com/org/_packaging/feed/npm/foo.tgz",
    ].join("\n"),
  );
  const bad = checkLockfiles(badDir);
  assert.equal(bad.status, "FAIL");
  assert.ok(bad.lines?.some((line) => line.includes("sha1 integrity hash")));
  assert.ok(bad.lines?.some((line) => line.includes("corporate mirror URL")));
  assert.ok(bad.lines?.some((line) => line.includes("non-npmjs tarball URL")));

  const goodDir = join(scratch, "lock-good");
  mkdirSync(goodDir, { recursive: true });
  writeFileSync(
    join(goodDir, "pnpm-lock.yaml"),
    "packages:\n  foo@1.0.0:\n    resolution: {integrity: sha512-abc==}\n",
  );
  assert.equal(checkLockfiles(goodDir).status, "PASS");
});

test("gitleaksCheck skips locally when missing and fails closed under CI=true", async () => {
  const local = await gitleaksCheck({ root: scratch, env: { PATH: "" } });
  assert.equal(local.status, "SKIP");
  assert.equal(local.executed, false);

  const ci = await gitleaksCheck({ root: scratch, env: { PATH: "", CI: "true" } });
  assert.equal(ci.status, "FAIL");
  assert.match(ci.detail ?? "", /required in CI/);

  // Even when a gitleaks binary is on PATH, a missing .gitleaks.toml must fail closed (P2).
  const noConfigDir = join(scratch, "gitleaks-no-config");
  const fakeBinDir = join(noConfigDir, "bin");
  mkdirSync(fakeBinDir, { recursive: true });
  const fakeExt = process.platform === "win32" ? ".cmd" : "";
  const fakeGitleaks = join(fakeBinDir, `gitleaks${fakeExt}`);
  writeFileSync(fakeGitleaks, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  let runnerCalled = false;
  const missingConfig = await gitleaksCheck({
    root: noConfigDir,
    env: { PATH: fakeBinDir },
    runner: async () => {
      runnerCalled = true;
      return { code: 0, signal: null, timedOut: false, stdout: "", stderr: "", ms: 0 };
    },
  });
  assert.equal(missingConfig.status, "FAIL");
  assert.equal(missingConfig.executed, false);
  assert.equal(runnerCalled, false);
  assert.match(missingConfig.detail ?? "", /missing \.gitleaks\.toml/);
});

test("lint-posts.ts fails a post with no frontmatter", () => {
  const file = join(scratch, "2026-12-10-broken.md");
  writeFileSync(file, "正文没有 frontmatter。\n");
  const result = Bun.spawnSync([process.execPath, join(HARNESS, "lint-posts.ts"), file], {
    cwd: tmpdir(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout.toString("utf8"), /missing YAML frontmatter block/);
});

test("resolves executables with Bun.which and runs .cmd/shell scripts with spaces in paths and args (P1)", async () => {
  const dir = join(scratch, "dir with spaces");
  mkdirSync(dir, { recursive: true });
  const ext = process.platform === "win32" ? ".cmd" : "";
  const tool = join(dir, `echo tool${ext}`);
  writeFileSync(
    tool,
    process.platform === "win32"
      ? "@echo off\r\necho arg1=%~1\r\necho arg2=%~2\r\n"
      : "#!/bin/sh\necho \"arg1=$1\"\necho \"arg2=$2\"\n",
    { mode: 0o755 },
  );

  const resolved = resolveExecutable("echo tool", { env: { Path: `"${dir}"` }, cwd: scratch });
  assert.equal(resolved, realpathSync.native(tool));
  assert.equal(resolveExecutable("absent-tool", { env: { Path: dir }, cwd: scratch }), null);

  if (resolved) {
    const result = await runProcess(resolved, ["hello world", "second arg"], { cwd: scratch, timeoutMs: 15_000 });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /arg1=hello world/);
    assert.match(result.stdout, /arg2=second arg/);
  }
});

test("typecheckCheck runs tsc via Bun in a workspace path containing spaces (P1)", async () => {
  const spacedRoot = join(scratch, "blog with spaces");
  mkdirSync(join(spacedRoot, "node_modules"), { recursive: true });
  symlinkSync(
    join(ROOT, "node_modules", "typescript"),
    join(spacedRoot, "node_modules", "typescript"),
    process.platform === "win32" ? "junction" : "dir",
  );
  writeFileSync(
    join(spacedRoot, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true, lib: ["ES2015"], types: [] }, include: ["ok.ts"] }),
  );
  writeFileSync(join(spacedRoot, "ok.ts"), "export const ok: number = 1;\n");

  const pass = await typecheckCheck(spacedRoot);
  assert.equal(pass.status, "PASS", `${pass.detail}: ${(pass.lines ?? []).join("\n")}`);

  writeFileSync(join(spacedRoot, "ok.ts"), "export const ok: number = 'bad';\n");
  const fail = await typecheckCheck(spacedRoot);
  assert.equal(fail.status, "FAIL");
}, 15_000);

test("runProcess kills timed-out child process trees including descendants (P2)", async () => {
  // Exercises real OS process-tree timeout + killTree (detached process group on Unix, taskkill /T on Windows).
  const pidFile = join(scratch, "grandchild.pid");
  const script = join(scratch, "spawn-grandchild.ts");
  writeFileSync(
    script,
    [
      'import { writeFileSync } from "node:fs";',
      'const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 60_000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });',
      `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      "setInterval(() => {}, 60_000);",
    ].join("\n"),
  );

  const result = await runProcess(process.execPath, [script], { cwd: scratch, timeoutMs: 1_500 });
  assert.equal(result.timedOut, true);

  const rawPid = readFileSync(pidFile, "utf8").trim();
  const grandchildPid = Number(rawPid);
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, `unexpected grandchild pid: ${rawPid}`);

  // Allow brief OS reaper settling after SIGKILL/taskkill before asserting the grandchild is dead.
  let alive = true;
  const deadline = performance.now() + 2_000;
  while (performance.now() < deadline) {
    try {
      process.kill(grandchildPid, 0);
    } catch {
      alive = false;
      break;
    }
    await Bun.sleep(50);
  }
  if (alive) {
    try {
      process.kill(grandchildPid, "SIGKILL");
    } catch {
      // Best-effort cleanup before failing assertion.
    }
  }
  assert.equal(alive, false, `grandchild PID ${grandchildPid} survived runProcess timeout`);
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
  const result = Bun.spawnSync([process.execPath, join(link, ".harness", "check.ts"), "--list"], {
    cwd: tmpdir(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  assert.equal(result.exitCode, 0, result.stderr.toString("utf8"));
  assert.match(result.stdout.toString("utf8"), /^lint-posts\t/);

  const lint = Bun.spawnSync([process.execPath, join(link, ".harness", "lint-posts.ts")], {
    cwd: tmpdir(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  assert.equal(lint.exitCode, 0, lint.stderr.toString("utf8"));
  assert.match(lint.stdout.toString("utf8"), /^lint-posts: /m);
});

test("both workflows invoke the gate once with SHA-pinned actions and explicit bun-version", () => {
  for (const name of ["lint-pr.yml", "publish.yml"]) {
    const document = readWorkflow(name);
    assert.deepEqual(gateViolations(document), [], name);
    assert.ok(firstGateStep(document) !== null, `${name} runs no harness gate`);
  }

  const lintPr = readWorkflow("lint-pr.yml");
  assert.ok(lintPr.on?.pull_request?.paths?.includes(".harness/**"), "lint-pr.yml does not watch .harness/**");
  assert.ok(lintPr.on?.pull_request?.paths?.includes(".gitleaks.toml"), "lint-pr.yml does not watch .gitleaks.toml");
});

test("the CI-parity guard rejects disabled jobs, unpinned actions, latest bun-version, and restated checks", () => {
  const mutations: ReadonlyArray<readonly [string, (document: WorkflowDocument) => void]> = [
    ["disabled job", (document) => void (job(document, "lint").if = false)],
    ["disabled job expression", (document) => void (job(document, "lint").if = "${{ false }}")],
    ["disabled step", (document) => void (stepIn(document, "lint", 0).if = false)],
    ["disabled step expression", (document) => void (stepIn(document, "lint", 0).if = "${{ false }}")],
    ["job continue-on-error", (document) => void (job(document, "lint")["continue-on-error"] = true)],
    ["job continue-on-error expression", (document) => void (job(document, "lint")["continue-on-error"] = "${{ true }}")],
    ["gate continue-on-error", (document) => void (gateStep(document)["continue-on-error"] = true)],
    ["gate continue-on-error expression", (document) => void (gateStep(document)["continue-on-error"] = "${{ true }}")],
    ["restated lint-posts", (document) => void (gateStep(document).run = "bun run .harness/lint-posts.ts")],
    ["restated bun test", (document) => void job(document, "lint").steps?.push({ run: "bun test ./.harness/check.test.ts" })],
    ["restated typecheck", (document) => void job(document, "lint").steps?.push({ run: "pnpm run typecheck" })],
    ["unpinned action tag", (document) => void (stepIn(document, "lint", 0).uses = "actions/checkout@v5")],
    ["bun-version latest", (document) => void (stepIn(document, "lint", 3).with = { "bun-version": "latest" })],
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
  const config = Bun.YAML.parse(readFileSync(join(ROOT, "publish.config.yaml"), "utf8")) as { exclude?: unknown };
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
