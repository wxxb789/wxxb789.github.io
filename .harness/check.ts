#!/usr/bin/env bun
import type { ChildProcess } from "node:child_process";
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = realpathSync.native(dirname(HARNESS_DIR));
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_FAILURE_LINES = 20;
const MAX_FAILURE_LINE_CHARS = 300;
const STATUSES: Readonly<Record<string, true>> = { PASS: true, FAIL: true, SKIP: true, BOUNDARY: true };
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
  platform?: NodeJS.Platform;
  cwd?: string;
}

export interface RunCliOptions {
  checks?: readonly CheckSpec[];
  optional?: readonly string[];
  title?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

interface RunProcessOptions {
  cwd?: string;
  timeoutMs?: number;
}

const CHECKS: readonly CheckSpec[] = [
  { id: "lint-posts", title: "Lint posts", run: lintPostsCheck },
  { id: "self-test", title: "Harness self-tests", run: selfTestCheck },
  { id: "eol", title: "Tracked text files use LF", run: eolCheck },
];

function environmentValue(env: NodeJS.ProcessEnv, name: string, caseInsensitive: boolean): string | undefined {
  if (!caseInsensitive) return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

export function resolveExecutable(name: string, options: ResolveExecutableOptions = {}): string | null {
  const { env = process.env, platform = process.platform, cwd = process.cwd() } = options;
  const windows = platform === "win32";
  const extensions = windows
    ? (environmentValue(env, "PATHEXT", true) || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [];
  const candidates: string[] = [];
  const addCandidates = (base: string): void => {
    if (windows && !/\.[^./\\]+$/.test(base)) {
      for (const extension of extensions) candidates.push(`${base}${extension}`);
      return;
    }
    candidates.push(base);
  };

  if (/[\\/]/.test(name)) {
    addCandidates(resolve(cwd, name));
  } else {
    const pathValue = environmentValue(env, "PATH", windows) ?? "";
    for (const entry of pathValue.split(windows ? ";" : ":").filter(Boolean)) {
      const quoted = windows && entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"');
      const dir = quoted ? entry.slice(1, -1) : entry;
      addCandidates(join(dir, name));
    }
  }

  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue;
      if (!windows) accessSync(candidate, constants.X_OK);
      return realpathSync.native(candidate);
    } catch {
      // Not in this PATH entry; keep searching.
    }
  }
  return null;
}

function readBounded(path: string): string {
  try {
    if (statSync(path).size <= MAX_OUTPUT_BYTES) {
      return readFileSync(path, "utf8").replaceAll("\r\n", "\n");
    }
    const fd = openSync(path, "r");
    const buffer = Buffer.alloc(MAX_OUTPUT_BYTES);
    readSync(fd, buffer, 0, buffer.length, 0);
    closeSync(fd);
    return `${buffer.toString("utf8").replaceAll("\r\n", "\n")}\n[output truncated]\n`;
  } catch {
    return "";
  }
}

function killTree(child: ChildProcess): void {
  const { pid } = child;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    const taskkill = resolveExecutable("taskkill") ?? "taskkill";
    spawnSync(taskkill, ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 10_000,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process already exited.
    }
  }
}

function runProcess(
  file: string,
  args: readonly string[],
  { cwd = ROOT, timeoutMs = DEFAULT_TIMEOUT_MS }: RunProcessOptions = {},
): Promise<ProcessResult> {
  const { promise, resolve: done } = Promise.withResolvers<ProcessResult>();
  const scratch = mkdtempSync(join(tmpdir(), "blog-harness-"));
  const stdoutPath = join(scratch, "stdout.log");
  const stderrPath = join(scratch, "stderr.log");
  const started = performance.now();
  let stdoutFd = -1;
  let stderrFd = -1;
  let child: ChildProcess;
  let timer: Timer | undefined;
  let fallback: Timer | undefined;
  let timedOut = false;
  let settled = false;

  const finish = (code: number | null, signal: NodeJS.Signals | null, setupError?: Error): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(fallback);
    const stdout = readBounded(stdoutPath);
    const stderr = readBounded(stderrPath);
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // A surviving grandchild may still hold a log file on Windows.
    }
    done({
      code,
      signal,
      timedOut,
      setupError,
      stdout,
      stderr,
      ms: Math.round(performance.now() - started),
    });
  };

  try {
    stdoutFd = openSync(stdoutPath, "w");
    stderrFd = openSync(stderrPath, "w");
    child = spawn(file, args, {
      cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", stdoutFd, stderrFd],
    });
  } catch (error) {
    if (stdoutFd !== -1) closeSync(stdoutFd);
    if (stderrFd !== -1) closeSync(stderrFd);
    finish(null, null, error instanceof Error ? error : new Error(String(error)));
    return promise;
  }
  closeSync(stdoutFd);
  closeSync(stderrFd);

  timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
    fallback = setTimeout(() => finish(null, "SIGKILL"), 4_000);
    fallback.unref();
  }, timeoutMs);

  child.once("error", (error) => finish(null, null, error));
  child.once("close", (code, signal) => finish(code, signal));
  return promise;
}

function describeExit({ code, signal }: Pick<ProcessResult, "code" | "signal">): string {
  if (code !== null) return `exit ${code}`;
  return signal ? `signal ${signal}` : "no exit status";
}

function lastLine(text: string, pattern: RegExp): string | null {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (line !== undefined && pattern.test(line)) return line;
  }
  return null;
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

async function lintPostsCheck(): Promise<CheckResult> {
  const result = await runProcess(process.execPath, [join(HARNESS_DIR, "lint-posts.mjs")], { timeoutMs: 60_000 });
  if (result.setupError) return failed(`could not start bun: ${result.setupError.message}`, "", false);
  if (result.timedOut) return failed("lint-posts timed out after 60s", result.stdout);
  const summary = lastLine(result.stdout, /^lint-posts: /);
  if (result.code !== 0) {
    return failed(summary ?? `lint-posts exited ${describeExit(result)}`, `${result.stdout}\n${result.stderr}`);
  }
  return { status: "PASS", detail: summary?.replace(/^lint-posts:\s*/, "") ?? "all posts linted" };
}

async function selfTestCheck(): Promise<CheckResult> {
  const files = ["lint-posts.test.mjs", "check.test.ts"].map((name) => join(HARNESS_DIR, name));
  const result = await runProcess(process.execPath, ["test", ...files], { timeoutMs: 180_000 });
  if (result.setupError) return failed(`could not start bun test: ${result.setupError.message}`, "", false);
  if (result.timedOut) return failed("self-tests timed out after 180s", result.stdout);
  const counts = testCounts(`${result.stdout}\n${result.stderr}`);
  if (result.code !== 0) {
    return failed(
      counts ? `${counts.fail} self-test(s) failed` : `self-tests exited ${describeExit(result)}`,
      `${result.stdout}\n${result.stderr}`,
    );
  }
  return { status: "PASS", detail: counts ? `${counts.pass} self-test(s) passed` : "self-tests passed" };
}

async function eolCheck(): Promise<CheckResult> {
  const git = resolveExecutable("git");
  if (!git) return { status: "SKIP", detail: "git not found on PATH", executed: false };
  const result = await runProcess(git, ["ls-files", "--eol"], { timeoutMs: 60_000 });
  if (result.setupError) return failed(`could not start git: ${result.setupError.message}`, "", false);
  if (result.timedOut) return failed("git ls-files --eol timed out after 60s", result.stdout);
  if (result.code !== 0) {
    return failed(`git ls-files --eol exited ${describeExit(result)}`, `${result.stdout}\n${result.stderr}`);
  }
  const entries = result.stdout.split("\n").filter(Boolean);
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

async function execute(check: CheckSpec): Promise<ExecutedCheck> {
  const started = performance.now();
  try {
    const result = await check.run();
    const validStatus = STATUSES[result.status] === true;
    const status: CheckStatus = validStatus ? result.status : "FAIL";
    return {
      id: check.id,
      title: check.title ?? check.id,
      status,
      detail: validStatus ? (result.detail ?? "") : `check returned invalid status ${JSON.stringify(result.status)}`,
      lines: result.lines === undefined ? [] : [...result.lines],
      executed: result.executed !== false,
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
  const optionalIds = new Set(options.optional ?? []);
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
