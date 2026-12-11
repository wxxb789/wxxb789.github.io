# Harness

The harness is one command. It resolves this repository from its own path, so it
works from the repo root, a subdirectory, or `$TEMP`.

```bash
pnpm install --frozen-lockfile
bun run .harness/check.ts
```

`package.json` owns the pointer: `"check": "bun run .harness/check.ts"`.
`bun run .harness/check.ts`, `--list`, and `--json` are equivalent entrypoints
for tools; `--json` prints one object
(`{"schema_version": 1, "ok": bool, "partial": [...], "checks": [...]}`) and
suppresses the human report. Unknown arguments print usage to stderr and exit
`2`, running nothing.

The runner and its tests are strict TypeScript (`.harness/check.ts`,
`.harness/check.test.ts`) executed by Bun. The post linter stays
`.harness/lint-posts.mjs`; the runner starts it with the same Bun binary.

## Checks

| id | what it proves |
|---|---|
| `lint-posts` | Every file in `posts/` passes `.harness/lint-posts.mjs`: frontmatter shape, internal `/notes/<slug>/` links, and the WRITING.md heuristics. Errors fail; warnings print and do not. |
| `self-test` | `bun test` on `.harness/lint-posts.test.mjs` and `.harness/check.test.ts` passes, including the must-fail lint fixtures, CWD independence, `--json` schema, and the real-YAML CI-parity assertions. |
| `eol` | `git ls-files --eol` reports no `i/crlf` or `i/mixed` tracked file. Needs `git` on `PATH`; without it the check is `SKIP`, which is a failure because every check is required. |

Checks run serially in the order above. Timing is printed slowest first, and
failure output is capped per check.

## Tests and typecheck

```bash
bun test ./.harness/check.test.ts
pnpm run typecheck
```

Keep the `./` prefix. Bun treats a bare `.harness/check.test.ts` argument as a
discovery filter and searches no dot-directories, so it matches no file; an
explicit `./.harness/...` path is read. `bun test` with no arguments discovers
nothing under `.harness/` for the same reason. The gate's `self-test` check
passes absolute paths.

`pnpm run typecheck` runs `tsc --project tsconfig.json` against `.harness/**/*.ts`
under `strict`, `noUncheckedIndexedAccess`, and `verbatimModuleSyntax`.
`tsconfig.json` is in the `lint-pr.yml` path filter.

## Statuses and exit codes

`PASS`, `FAIL`, `SKIP`, `BOUNDARY`. All three checks are required, so any
non-`PASS` status fails the gate. A skip on an explicitly optional check would
print `GATE: PASS (partial: <ids>)`; this repo declares none. Zero executed
checks fail. Exit `0` = pass, `1` = check failure, `2` = bad invocation or the
harness itself could not run.

## CI wiring

`.github/workflows/lint-pr.yml` (pull requests) and
`.github/workflows/publish.yml` (push to `main`) install with
`pnpm install --frozen-lockfile` and add Bun through
`oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2`. Both then run
three steps: `bun run .harness/check.ts`, `bun test ./.harness/check.test.ts`,
and `pnpm run typecheck`. Neither workflow names `lint-posts` directly;
`.harness/check.test.ts` parses both YAML files and fails when the gate is
disabled, made failure-tolerant, or replaced with an individual check.

## Dot directories and the site build

`.harness/` starts with a dot, and `anc` prunes every dot-prefixed directory
before it consults `publish.config.yaml`. The directory is therefore never part
of the site walk, is absent from `content-report.json`, and must never appear in
`exclude`: a pattern matching zero files is a fatal build error. The old
`scripts/**` pattern was deleted for the same reason once `scripts/` moved here.
`.harness/check.test.ts` parses `publish.config.yaml` and fails when `exclude`
names a dot directory or `scripts/**`.

## Platform and dependencies

Bun 1.4 or newer, Windows or Linux. The runner spawns argv arrays only (no
shell), resolves `git` through `PATHEXT`, normalizes child CRLF to LF, and kills
a timed-out process tree with `taskkill /T` on Windows. The lint checks use the
repo's site devDependencies (`yaml`, `remark-parse`, `unified`); `typescript` and
`@types/bun` exist only for `pnpm run typecheck`. Tier A: no waivers, no groups,
no `lib/`.
