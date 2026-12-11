#!/usr/bin/env bun
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lintPosts } from "./lint-posts.ts";

const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = realpathSync.native(dirname(HARNESS_DIR));
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_FAILURE_LINES = 20;
const MAX_FAILURE_LINE_CHARS = 300;
const STATUSES: Readonly<Record<string, true>> = { PASS: true, FAIL: true, SKIP: true, BOUNDARY: true };
const LOCKFILE_CANDIDATES = ["pnpm-lock.yaml", "bun.lock"] as const;
const LOCKFILE_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["corporate mirror URL", /\b(?:visualstudio\.com|pkgs\.dev\.azure\.com|dev\.azure\.com)\b/i],
  ["non-npmjs tarball URL", /^\s*tarball:\s*https?:\/\/(?!registry\.npmjs\.org\/)/i],
  ["sha1 integrity hash", /\bsha1-[A-Za-z0-9+/=]+/],
];
const USAGE = [
  "usage: bun .harness/check.ts [--list] [--json]",
  "  --list  print check ids and titles",
  "  --json  print one JSON object instead of the human report",
  "",
].join("\n");

export type CheckStatus = "PASS" | "FAIL" | "SKIP" | "BOUNDARY";

export interface CheckResult {
  status: CheckStatus;
  detail?: string;
  lines?: readonly string[];
  executed?: boolean;
}

export interface CheckSpec {
  id: string;
  title?: string;
  optional?: boolean;
  run: () => CheckResult | Promise<CheckResult>;
}

export interface ExecutedCheck {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
  lines: string[];
  executed: boolean;
  ms: number;
}

export interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  setupError?: Error;
  stdout: string;
  stderr: string;
  ms: number;
}

export interface ResolveExecutableOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface RunCliOptions {
  checks?: readonly CheckSpec[];
  optional?: readonly string[];
  title?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export interface RunProcessOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

const CHECKS: readonly CheckSpec[] = [
  { id: "lint-posts", title: "Lint posts", run: lintPostsCheck },
  { id: "typecheck", title: "TypeScript typecheck", run: () => typecheckCheck() },
  { id: "self-test", title: "Harness self-tests", run: selfTestCheck },
  { id: "eol", title: "Tracked text files use LF", run: eolCheck },
  { id: "lockfile-hygiene", title: "Lockfile hygiene", run: () => checkLockfiles() },
  { id: "gitleaks", title: "Secret scan (gitleaks)", optional: true, run: () => gitleaksCheck() },
];

function pathFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === "path");
  const raw = key === undefined ? undefined : env[key];
  if (raw === undefined) return undefined;
  const separator = process.platform === "win32" ? ";" : ":";
  return raw
    .split(separator)
    .map((entry) => (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry))
    .join(separator);
}

export function resolveExecutable(name: string, options: ResolveExecutableOptions = {}): string | null {
  const { env = process.env, cwd = ROOT } = options;
  const path = pathFromEnv(env);
  const found = Bun.which(name, {
    cwd,
    ...(path !== undefined ? { PATH: path } : {}),
  });
  return found ? canonicalPath(found) : null;
}

async function readBounded(path: string): Promise<string> {
  try {
    const file = Bun.file(path);
    const size = file.size;
    const text = (await file.slice(0, MAX_OUTPUT_BYTES).text()).replaceAll("\r\n", "\n");
    return size > MAX_OUTPUT_BYTES ? `${text}\n[output truncated]\n` : text;
  } catch {
    return "";
  }
}

function killTree(pid: number): void {
  if (process.platform === "win32") {
    const taskkill = Bun.which("taskkill") ?? "taskkill";
    Bun.spawnSync([taskkill, "/PID", String(pid), "/T", "/F"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process already exited.
    }
  }
}

function quoteForCmd(argument: string): string {
  // Double-quote every token and neutralize cmd.exe metacharacters (% and ") inside the command line.
  return `"${argument.replaceAll('"', '""').replaceAll("%", "%%")}"`;
}

export async function runProcess(
  file: string,
  args: readonly string[],
  { cwd = ROOT, timeoutMs = DEFAULT_TIMEOUT_MS, env }: RunProcessOptions = {},
): Promise<ProcessResult> {
  const scratch = mkdtempSync(join(tmpdir(), "blog-harness-"));
  const stdoutPath = join(scratch, "stdout.log");
  const stderrPath = join(scratch, "stderr.log");
  const started = performance.now();
  let timedOut = false;
  let timer: Timer | undefined;
  let fallback: Timer | undefined;
  let stdoutFd = -1;
  let stderrFd = -1;

  try {
    stdoutFd = openSync(stdoutPath, "w");
    stderrFd = openSync(stderrPath, "w");
    let child: ChildProcess;
    if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(file)) {
      if ([file, ...args].some((part) => /[\r\n]/.test(part))) {
        throw new Error("batch arguments cannot contain newlines");
      }
      const comspec = process.env.ComSpec || resolveExecutable("cmd.exe") || "cmd.exe";
      const commandLine = `"${[file, ...args].map(quoteForCmd).join(" ")}"`;
      child = spawn(comspec, ["/d", "/s", "/c", commandLine], {
        cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: ["ignore", stdoutFd, stderrFd],
      });
    } else {
      child = spawn(file, args, {
        cwd,
        env,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", stdoutFd, stderrFd],
      });
    }
    closeSync(stdoutFd);
    closeSync(stderrFd);
    stdoutFd = -1;
    stderrFd = -1;

    const { promise: exited, resolve: done } = Promise.withResolvers<{
      code: number | null;
      signal: NodeJS.Signals | null;
      setupError?: Error;
    }>();
    let settled = false;
    const settle = (code: number | null, signal: NodeJS.Signals | null, setupError?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(fallback);
      done({ code, signal, setupError });
    };
    timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) killTree(child.pid);
      fallback = setTimeout(() => settle(null, "SIGKILL"), 4_000);
      fallback.unref();
    }, timeoutMs);
    child.once("error", (error) => settle(null, null, error));
    child.once("close", (code, signal) => settle(code, signal));

    const { code, signal, setupError } = await exited;
    const [stdout, stderr] = await Promise.all([readBounded(stdoutPath), readBounded(stderrPath)]);
    return {
      code,
      signal,
      timedOut,
      setupError,
      stdout,
      stderr,
      ms: Math.round(performance.now() - started),
    };
  } catch (error) {
    if (stdoutFd !== -1) closeSync(stdoutFd);
    if (stderrFd !== -1) closeSync(stderrFd);
    clearTimeout(timer);
    clearTimeout(fallback);
    return {
      code: null,
      signal: null,
      timedOut,
      setupError: error instanceof Error ? error : new Error(String(error)),
      stdout: await readBounded(stdoutPath),
      stderr: await readBounded(stderrPath),
      ms: Math.round(performance.now() - started),
    };
  } finally {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // A surviving grandchild may still hold a log file on Windows.
    }
  }
}

function describeExit({ code, signal }: Pick<ProcessResult, "code" | "signal">): string {
  if (code !== null) return `exit ${code}`;
  return signal ? `signal ${signal}` : "no exit status";
}

function testCounts(output: string): { pass: number; fail: number } | null {
  const pass = /^\s*(\d+) pass\b/m.exec(output)?.[1];
  const fail = /^\s*(\d+) fail\b/m.exec(output)?.[1];
  if (pass === undefined || fail === undefined) return null;
  return { pass: Number(pass), fail: Number(fail) };
}

function failureLines(text: string): string[] {
  const lines = text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");
  const flagged = lines.filter((line) =>
    /\berror\b|^not ok\b|^# fail\b|^\(fail\)|\s+error:|\bexpected\b|\bactual\b/i.test(line),
  );
  return flagged.length > 0 ? flagged : lines;
}

function failed(detail: string, text: string, executed = true): CheckResult {
  return { status: "FAIL", detail, lines: failureLines(text), executed };
}

function lintPostsCheck(): CheckResult {
  const result = lintPosts();
  if (result.postCount === 0) {
    return failed("no posts found under posts/", "");
  }
  if (result.errorCount > 0) {
    return {
      status: "FAIL",
      detail: result.summary,
      lines: result.formatted,
      executed: true,
    };
  }
  return { status: "PASS", detail: result.summary };
}

export async function typecheckCheck(root = ROOT): Promise<CheckResult> {
  const tscEntry = join(root, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tscEntry)) {
    return failed("node_modules/typescript/bin/tsc not found (run pnpm install)", "", false);
  }
  const result = await runProcess(process.execPath, [tscEntry, "--project", join(root, "tsconfig.json"), "--noEmit"], {
    cwd: root,
    timeoutMs: 120_000,
  });
  if (result.setupError) return failed(`could not start tsc: ${result.setupError.message}`, "", false);
  if (result.timedOut) return failed("typecheck timed out after 120s", `${result.stdout}\n${result.stderr}`);
  if (result.code !== 0) {
    return failed(`tsc failed (${describeExit(result)})`, `${result.stdout}\n${result.stderr}`);
  }
  return { status: "PASS", detail: "tsconfig.json clean" };
}

async function selfTestCheck(): Promise<CheckResult> {
  const files = [...new Bun.Glob("*.test.ts").scanSync({ cwd: HARNESS_DIR, onlyFiles: true })]
    .sort()
    .map((name) => join(HARNESS_DIR, name));
  if (files.length === 0) return failed("no *.test.ts files found under .harness/", "", false);
  const result = await runProcess(process.execPath, ["test", ...files], { timeoutMs: 180_000 });
  if (result.setupError) return failed(`could not start bun test: ${result.setupError.message}`, "", false);
  if (result.timedOut) return failed("self-tests timed out after 180s", result.stdout);
  const counts = testCounts(`${result.stdout}\n${result.stderr}`);
  if (result.code !== 0) {
    return failed(
      counts ? `${counts.fail} self-test(s) failed` : `self-tests failed (${describeExit(result)})`,
      `${result.stdout}\n${result.stderr}`,
    );
  }
  return { status: "PASS", detail: counts ? `${counts.pass} self-test(s) passed` : "self-tests passed" };
}

export function evaluateEolOutput(stdout: string): CheckResult {
  const entries = stdout.split("\n").filter((line) => line.trim() !== "");
  if (entries.length === 0) {
    return failed("git ls-files --eol returned 0 tracked files", "");
  }
  const bad: string[] = [];
  for (const line of entries) {
    const match = /^i\/(crlf|mixed)\b/.exec(line);
    if (!match) continue;
    const kind = match[1] ?? "";
    const tab = line.indexOf("\t");
    const path = (tab === -1 ? line.trim().split(/\s+/).slice(3).join(" ") : line.slice(tab + 1)).trim();
    bad.push(`${path} (i/${kind})`);
  }
  if (bad.length > 0) return failed(`${bad.length} tracked file(s) have CRLF or mixed endings`, bad.join("\n"));
  return { status: "PASS", detail: `${entries.length} tracked files, all LF in the index` };
}

async function eolCheck(): Promise<CheckResult> {
  const git = resolveExecutable("git");
  if (!git) return { status: "SKIP", detail: "git not found on PATH", executed: false };
  const result = await runProcess(git, ["ls-files", "--eol"], { timeoutMs: 60_000 });
  if (result.setupError) return failed(`could not start git: ${result.setupError.message}`, "", false);
  if (result.timedOut) return failed("git ls-files --eol timed out after 60s", result.stdout);
  if (result.code !== 0) {
    return failed(`git ls-files --eol failed (${describeExit(result)})`, `${result.stdout}\n${result.stderr}`);
  }
  return evaluateEolOutput(result.stdout);
}

export function checkLockfiles(root = ROOT): CheckResult {
  const present = LOCKFILE_CANDIDATES.filter((name) => existsSync(join(root, name)));
  if (present.length === 0) {
    return failed(`no lockfile found (${LOCKFILE_CANDIDATES.join(" or ")})`, "");
  }
  const violations: string[] = [];
  for (const name of present) {
    const lines = readFileSync(join(root, name), "utf8").replaceAll("\r\n", "\n").split("\n");
    lines.forEach((line, index) => {
      for (const [label, pattern] of LOCKFILE_RULES) {
        if (pattern.test(line)) {
          violations.push(`${name}:${index + 1}: ${label}: ${line.trim()}`);
        }
      }
    });
  }
  if (violations.length > 0) {
    return {
      status: "FAIL",
      detail: `${violations.length} lockfile hygiene violation(s)`,
      lines: violations,
      executed: true,
    };
  }
  return { status: "PASS", detail: `${present.join(", ")} clean` };
}

export interface GitleaksCheckOptions {
  root?: string;
  env?: NodeJS.ProcessEnv;
  runner?: typeof runProcess;
}

export async function gitleaksCheck(options: GitleaksCheckOptions = {}): Promise<CheckResult> {
  const { root = ROOT, env = process.env, runner = runProcess } = options;
  const gitleaks = resolveExecutable("gitleaks", { env, cwd: root });
  const isCi = env.CI === "true" || env.GITHUB_ACTIONS === "true";
  if (!gitleaks) {
    if (isCi) return failed("gitleaks not found on PATH (required in CI)", "", false);
    return { status: "SKIP", detail: "gitleaks not found on PATH", executed: false };
  }
  const args = ["detect", "--source", root, "--no-git", "--redact", "--no-banner"];
  const configPath = join(root, ".gitleaks.toml");
  if (!existsSync(configPath)) {
    return failed("missing .gitleaks.toml (required by harness-standard §12)", "", false);
  }
  args.push("--config", configPath);
  const result = await runner(gitleaks, args, { cwd: root, timeoutMs: 120_000 });
  if (result.setupError) return failed(`could not start gitleaks: ${result.setupError.message}`, "", false);
  if (result.timedOut) return failed("gitleaks timed out after 120s", `${result.stdout}\n${result.stderr}`);
  if (result.code !== 0) {
    return failed(`gitleaks failed (${describeExit(result)})`, `${result.stdout}\n${result.stderr}`);
  }
  return { status: "PASS", detail: "no secrets found" };
}

async function execute(check: CheckSpec): Promise<ExecutedCheck> {
  const started = performance.now();
  try {
    const result = await check.run();
    const validStatus = STATUSES[result.status] === true;
    const status: CheckStatus = validStatus ? result.status : "FAIL";
    const defaultExecuted = status !== "SKIP" && status !== "BOUNDARY";
    return {
      id: check.id,
      title: check.title ?? check.id,
      status,
      detail: validStatus ? (result.detail ?? "") : `check returned invalid status ${JSON.stringify(result.status)}`,
      lines: result.lines === undefined ? [] : [...result.lines],
      executed: result.executed ?? defaultExecuted,
      ms: Math.round(performance.now() - started),
    };
  } catch (error) {
    return {
      id: check.id,
      title: check.title ?? check.id,
      status: "FAIL",
      detail: `check crashed: ${error instanceof Error ? error.message : String(error)}`,
      lines: [],
      executed: false,
      ms: Math.round(performance.now() - started),
    };
  }
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function boundLines(lines: readonly string[]): string[] {
  const shown = lines.slice(0, MAX_FAILURE_LINES).map((line) =>
    line.length > MAX_FAILURE_LINE_CHARS ? `${line.slice(0, MAX_FAILURE_LINE_CHARS)}...` : line,
  );
  if (lines.length > MAX_FAILURE_LINES) shown.push(`... (${lines.length - MAX_FAILURE_LINES} more line(s))`);
  return shown;
}

export async function runCli(argv: readonly string[], options: RunCliOptions = {}): Promise<number> {
  const checks = options.checks ?? CHECKS;
  const optionalIds = new Set<string>(options.optional ?? checks.filter((check) => check.optional).map((check) => check.id));
  const title = options.title ?? "blog harness";
  const stdout = options.stdout ?? ((text: string): void => void process.stdout.write(text));
  const stderr = options.stderr ?? ((text: string): void => void process.stderr.write(text));
  let json = false;
  let list = false;

  for (const argument of argv) {
    if (argument === "--json") json = true;
    else if (argument === "--list") list = true;
    else if (argument === "--") continue;
    else {
      stderr(`${USAGE}unknown argument: ${argument}\n`);
      return 2;
    }
  }
  if (json && list) {
    stderr(`${USAGE}--list and --json cannot be combined\n`);
    return 2;
  }
  if (list) {
    stdout(`${checks.map((check) => `${check.id}\t${check.title ?? check.id}`).join("\n")}\n`);
    return 0;
  }

  if (!json) stdout(`== ${title} (${checks.length} check${checks.length === 1 ? "" : "s"})\n`);
  const results: ExecutedCheck[] = [];
  for (const check of checks) {
    const result = await execute(check);
    if (result.status !== "PASS" && result.status !== "FAIL" && !optionalIds.has(result.id)) {
      result.detail = `${result.status} (required): ${result.detail.trim() || "no reason given"}`;
      result.status = "FAIL";
    }
    results.push(result);
    if (!json) {
      stdout(`${result.status.padEnd(7)}${result.title} (${result.detail}) [${seconds(result.ms)}]\n`);
      if (result.status === "FAIL") {
        for (const line of boundLines(result.lines)) stdout(`  ${line}\n`);
      }
    }
  }

  const failures = results.filter((result) => result.status === "FAIL");
  const partial = results
    .filter((result) => (result.status === "SKIP" || result.status === "BOUNDARY") && optionalIds.has(result.id))
    .map((result) => result.id);
  const executed = results.filter((result) => result.executed).length;
  const noExecution = results.length === 0 || executed === 0;
  const ok = failures.length === 0 && !noExecution;

  if (json) {
    const reported = results.map(({ id, status, detail, ms }) => ({ id, status, detail, ms }));
    stdout(`${JSON.stringify({ schema_version: 1, ok, partial, checks: reported })}\n`);
    return ok ? 0 : 1;
  }

  const passed = results.filter((result) => result.status === "PASS").length;
  const failedCount = results.filter((result) => result.status === "FAIL").length;
  const skipped = results.filter((result) => result.status === "SKIP" || result.status === "BOUNDARY").length;
  stdout("\nTiming (slowest first):\n");
  for (const result of [...results].sort((a, b) => b.ms - a.ms)) {
    stdout(`  ${seconds(result.ms).padStart(5)}  ${result.id}\n`);
  }
  stdout(`${passed} passed, ${failedCount} failed, ${skipped} skipped\n`);
  if (noExecution) stdout("GATE: FAIL (no check executed)\n");
  else if (!ok) stdout("GATE: FAIL\n");
  else if (partial.length > 0) stdout(`GATE: PASS (partial: ${partial.join(", ")})\n`);
  else stdout("GATE: PASS\n");
  return ok ? 0 : 1;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return canonicalPath(entry) === canonicalPath(fileURLToPath(import.meta.url));
}

if (isDirectRun()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
