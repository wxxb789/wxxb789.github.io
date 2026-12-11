# Harness

Single entrypoint, CWD-independent (works from repo root, subdir, or `$TEMP`):

```bash
pnpm install --frozen-lockfile
bun run .harness/check.ts
```

`package.json` owns `"check": "bun run .harness/check.ts"`. Supports `--list`
and `--json` (`{"schema_version": 1, "ok", "partial", "checks"}`). Unknown args
print usage to stderr and exit `2` without running checks.

All harness code (`.harness/check.ts`, `.harness/lint-posts.ts`,
`.harness/*.test.ts`, and `.github/scripts/install-gitleaks.ts`) is strict
TypeScript executed on Bun, using `Bun.YAML.parse`, `Bun.Glob`, and `Bun.which`.

## Checks

| id | required | what it proves |
|---|---|---|
| `lint-posts` | yes | In-process `lintPosts()` over `posts/`: frontmatter, `/notes/<slug>/` links, and `WRITING.md` rules. |
| `typecheck` | yes | `tsc --project tsconfig.json --noEmit` passes under `strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`. |
| `self-test` | yes | `bun test` on `.harness/*.test.ts`: lint fixtures, fail-closed checks, lockfile/gitleaks tests, and YAML CI parity. |
| `eol` | yes | `git ls-files --eol` returns `>0` tracked files with zero `i/crlf` or `i/mixed` entries. |
| `lockfile-hygiene` | yes | `pnpm-lock.yaml` / `bun.lock` contains no corporate mirrors, non-npmjs tarballs, or `sha1-` hashes. |
| `gitleaks` | CI only | `gitleaks detect --no-git` with `.gitleaks.toml`. Optional `SKIP` locally if absent; `FAIL` under `CI=true`. |

## Running tests directly

```bash
bun test ./.harness/check.test.ts ./.harness/lint-posts.test.ts
pnpm run typecheck
```

Keep the `./` prefix: Bun skips dot-directories during bare discovery.

## Statuses and exit codes

`PASS`, `FAIL`, `SKIP`, `BOUNDARY`. Required checks rewrite non-`PASS` to
`FAIL`. Optional `SKIP`/`BOUNDARY` emits `GATE: PASS (partial: <ids>)`. Zero
executed checks always fail closed (`GATE: FAIL`, exit `1`). Exit `0` pass,
`1` failure, `2` usage/setup error.

## CI wiring & dot-directory exclusion

`.github/workflows/lint-pr.yml` and `.github/workflows/publish.yml` pin every
third-party `uses:` to a 40-char commit SHA, pin `bun-version: 1.4.5`, install
`gitleaks`, and run `bun run .harness/check.ts` once. `.harness/check.test.ts`
parses both workflows with `Bun.YAML.parse` and fails on disabled jobs/steps,
unpinned actions, `bun-version: latest`, or restated check steps.

`anc` prunes dot-directories before checking `publish.config.yaml`, so
`.harness/` is never published and must never appear in `exclude` (zero-match
patterns fail the build). `.harness/check.test.ts` guards `publish.config.yaml`.

## Platform & dependencies

Bun `1.4.5+` on Windows or Linux. Child processes use temp-file stdio with
`Bun.file().slice()` bounds, `windowsHide: true`, detached process groups on
Unix (`process.kill(-pid)`), and `taskkill /T` on Windows timeouts.
DevDependencies: `remark-parse`, `unified`, `typescript`, `@types/bun`. No
waivers, no `--group`.
