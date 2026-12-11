#!/usr/bin/env node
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
const STATUSES = new Set(["PASS", "FAIL", "SKIP", "BOUNDARY"]);
const USAGE = [
  "usage: node .harness/check.mjs [--list] [--json]",
  "  --list  print check ids and titles",
  "  --json  print one JSON object instead of the human report",
  "",
].join("\n");

const CHECKS = [
  { id: "lint-posts", title: "Lint posts", run: lintPostsCheck },
  { id: "self-test", title: "Harness self-tests", run: selfTestCheck },
  { id: "eol", title: "Tracked text files use LF", run: eolCheck },
];

function environmentValue(env, name, caseInsensitive) {
  if (!caseInsensitive) return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

export function resolveExecutable(name, options = {}) {
  const { env = process.env, platform = process.platform, cwd = process.cwd() } = options;
  const windows = platform === "win32";
  const extensions = windows
    ? (environmentValue(env, "PATHEXT", true) || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [];
  const candidates = [];
  const addCandidates = (base) => {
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

function readBounded(path) {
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

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const taskkill = resolveExecutable("taskkill") ?? "taskkill";
    spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 10_000,
    });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process already exited.
    }
  }
}

function runProcess(file, args, { cwd = ROOT, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((done) => {
    const scratch = mkdtempSync(join(tmpdir(), "blog-harness-"));
    const stdoutPath = join(scratch, "stdout.log");
    const stderrPath = join(scratch, "stderr.log");
    const started = performance.now();
    let stdoutFd;
    let stderrFd;
    let child;
    let timer;
    let fallback;
    let timedOut = false;
    let settled = false;

    const finish = (code, signal, setupError) => {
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
      if (stdoutFd !== undefined) closeSync(stdoutFd);
      if (stderrFd !== undefined) closeSync(stderrFd);
      finish(null, null, error);
      return;
    }
    closeSync(stdoutFd);
    closeSync(stderrFd);

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      fallback = setTimeout(() => finish(null, "SIGKILL"), 4_000);
      fallback.unref?.();
    }, timeoutMs);

    child.once("error", (error) => finish(null, null, error));
    child.once("close", (code, signal) => finish(code, signal));
  });
}

function describeExit({ code, signal }) {
  if (code !== null) return `exit ${code}`;
  return signal ? `signal ${signal}` : "no exit status";
}

function lastLine(text, pattern) {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  for (let index = lines.length - 1; index >= 0; index--) {
    if (pattern.test(lines[index])) return lines[index];
  }
  return null;
}

function testCounts(output) {
  const pass = /^(?:#\s*|\u2139\s*)pass\s+(\d+)/m.exec(output)?.[1];
  const fail = /^(?:#\s*|\u2139\s*)fail\s+(\d+)/m.exec(output)?.[1];
  if (pass === undefined || fail === undefined) return null;
  return { pass: Number(pass), fail: Number(fail) };
}

function failureLines(text) {
  const lines = text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");
  const flagged = lines.filter((line) =>
    /\berror\b|^not ok\b|^# fail\b|^\s+error:|\bexpected\b|\bactual\b/.test(line),
  );
  return flagged.length > 0 ? flagged : lines;
}

function failed(detail, text, executed = true) {
  return { status: "FAIL", detail, lines: failureLines(text), executed };
}

async function lintPostsCheck() {
  const result = await runProcess(process.execPath, [join(HARNESS_DIR, "lint-posts.mjs")], { timeoutMs: 60_000 });
  if (result.setupError) return failed(`could not start node: ${result.setupError.message}`, "", false);
  if (result.timedOut) return failed("lint-posts timed out after 60s", result.stdout);
  const summary = lastLine(result.stdout, /^lint-posts: /);
  if (result.code !== 0) {
    return failed(summary ?? `lint-posts exited ${describeExit(result)}`, `${result.stdout}\n${result.stderr}`);
  }
  return { status: "PASS", detail: summary?.replace(/^lint-posts:\s*/, "") ?? "all posts linted" };
}

async function selfTestCheck() {
  const files = ["lint-posts.test.mjs", "check.test.mjs"].map((name) => join(HARNESS_DIR, name));
  const result = await runProcess(process.execPath, ["--test", ...files], { timeoutMs: 180_000 });
  if (result.setupError) return failed(`could not start node --test: ${result.setupError.message}`, "", false);
  if (result.timedOut) return failed("self-tests timed out after 180s", result.stdout);
  const counts = testCounts(result.stdout);
  if (result.code !== 0) {
    return failed(
      counts ? `${counts.fail} self-test(s) failed` : `self-tests exited ${describeExit(result)}`,
      `${result.stdout}\n${result.stderr}`,
    );
  }
  return { status: "PASS", detail: counts ? `${counts.pass} self-test(s) passed` : "self-tests passed" };
}

async function eolCheck() {
  const git = resolveExecutable("git");
  if (!git) return { status: "SKIP", detail: "git not found on PATH", executed: false };
  const result = await runProcess(git, ["ls-files", "--eol"], { timeoutMs: 60_000 });
  if (result.setupError) return failed(`could not start git: ${result.setupError.message}`, "", false);
  if (result.timedOut) return failed("git ls-files --eol timed out after 60s", result.stdout);
  if (result.code !== 0) {
    return failed(`git ls-files --eol exited ${describeExit(result)}`, `${result.stdout}\n${result.stderr}`);
  }
  const entries = result.stdout.split("\n").filter(Boolean);
  const bad = [];
  for (const line of entries) {
    const match = /^i\/(crlf|mixed)\b/.exec(line);
    if (!match) continue;
    const tab = line.indexOf("\t");
    const path = (tab === -1 ? line.trim().split(/\s+/).slice(3).join(" ") : line.slice(tab + 1)).trim();
    bad.push(`${path} (i/${match[1]})`);
  }
  if (bad.length > 0) return failed(`${bad.length} tracked file(s) have CRLF or mixed endings`, bad.join("\n"));
  return { status: "PASS", detail: `${entries.length} tracked files, all LF in the index` };
}

async function execute(check) {
  const started = performance.now();
  try {
    const result = await check.run();
    const status = STATUSES.has(result?.status) ? result.status : "FAIL";
    return {
      id: check.id,
      title: check.title ?? check.id,
      status,
      detail: status === result?.status ? (result.detail ?? "") : `check returned invalid status ${JSON.stringify(result?.status)}`,
      lines: Array.isArray(result?.lines) ? result.lines : [],
      executed: result?.executed !== false,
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

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function boundLines(lines) {
  const shown = lines.slice(0, MAX_FAILURE_LINES).map((line) =>
    line.length > MAX_FAILURE_LINE_CHARS ? `${line.slice(0, MAX_FAILURE_LINE_CHARS)}...` : line,
  );
  if (lines.length > MAX_FAILURE_LINES) shown.push(`... (${lines.length - MAX_FAILURE_LINES} more line(s))`);
  return shown;
}

export async function runCli(argv, options = {}) {
  const {
    checks = CHECKS,
    optional = [],
    title = "blog harness",
    stdout = (text) => process.stdout.write(text),
    stderr = (text) => process.stderr.write(text),
  } = options;
  const optionalIds = new Set(optional);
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
  const results = [];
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
    const checks = results.map(({ id, status, detail, ms }) => ({ id, status, detail, ms }));
    stdout(`${JSON.stringify({ schema_version: 1, ok, partial, checks })}\n`);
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

function canonicalPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url));
}

if (isDirectRun()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
