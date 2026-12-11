#!/usr/bin/env bun
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// SHA-256 values from the checksums asset attached to this exact release:
// https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1
const VERSION = "8.30.1";
const CHECKSUMS: Readonly<Record<string, { archive: string; sha256: string }>> = {
  x64: {
    archive: `gitleaks_${VERSION}_linux_x64.tar.gz`,
    sha256: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
  },
  arm64: {
    archive: `gitleaks_${VERSION}_linux_arm64.tar.gz`,
    sha256: "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
  },
};

if (process.platform !== "linux") {
  throw new Error(`Gitleaks setup supports Linux runners only (got ${process.platform})`);
}
const target = CHECKSUMS[process.arch];
if (!target) {
  throw new Error(`Unsupported Linux architecture for gitleaks: ${process.arch}`);
}
const runnerTemp = process.env.RUNNER_TEMP;
const githubPath = process.env.GITHUB_PATH;
if (!runnerTemp || !githubPath) {
  throw new Error("RUNNER_TEMP and GITHUB_PATH are required");
}

const destination = join(runnerTemp, `blog-gitleaks-${VERSION}`);
const binary = join(destination, "gitleaks");
mkdirSync(destination, { recursive: true });

function installedVersion(): string | null {
  if (!existsSync(binary)) return null;
  try {
    const probe = Bun.spawnSync([binary, "version"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    return probe.exitCode === 0 ? probe.stdout.toString("utf8").trim() : null;
  } catch {
    return null;
  }
}

if (installedVersion() !== VERSION) {
  const url = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/${target.archive}`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  if (digest !== target.sha256) {
    throw new Error(`SHA-256 mismatch for ${target.archive}: expected ${target.sha256}, got ${digest}`);
  }
  const archivePath = join(destination, target.archive);
  writeFileSync(archivePath, bytes);
  const extract = Bun.spawnSync(["tar", "--extract", "--gzip", "--file", archivePath, "--directory", destination, "gitleaks"], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (extract.exitCode !== 0) {
    throw new Error(`Failed to extract ${target.archive} (exit ${extract.exitCode})`);
  }
  chmodSync(binary, 0o755);
}

if (installedVersion() !== VERSION) {
  throw new Error(`Gitleaks setup produced the wrong version (expected ${VERSION})`);
}

const existing = await Bun.file(githubPath).exists() ? await Bun.file(githubPath).text() : "";
await Bun.write(githubPath, `${existing}${destination}\n`);
