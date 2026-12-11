# Harness

The harness is one command. It resolves this repository from its own path, so it
works from the repo root, a subdirectory, or `$TEMP`.

```bash
pnpm install --frozen-lockfile
pnpm run check
```

`package.json` owns the only pointer: `"check": "node .harness/check.mjs"`.
`node .harness/check.mjs`, `--list`, and `--json` are equivalent entrypoints for
tools; `--json` prints one object
(`{"schema_version": 1, "ok": bool, "partial": [...], "checks": [...]}`) and
suppresses the human report. Unknown arguments print usage to stderr and exit
`2`, running nothing.

## Checks

| id | what it proves |
|---|---|
| `lint-posts` | Every file in `posts/` passes `.harness/lint-posts.mjs`: frontmatter shape, internal `/notes/<slug>/` links, and the WRITING.md heuristics. Errors fail; warnings print and do not. |
| `self-test` | `node --test .harness/lint-posts.test.mjs .harness/check.test.mjs` passes, including the must-fail lint fixtures, CWD independence, `--json` schema, and the real-YAML CI-parity assertions. |
| `eol` | `git ls-files --eol` reports no `i/crlf` or `i/mixed` tracked file. Needs `git` on `PATH`; without it the check is `SKIP`, which is a failure because every check is required. |

Checks run serially in the order above. Timing is printed slowest first, and
failure output is capped per check.

## Statuses and exit codes

`PASS`, `FAIL`, `SKIP`, `BOUNDARY`. All three checks are required, so any
non-`PASS` status fails the gate. A skip on an explicitly optional check would
print `GATE: PASS (partial: <ids>)`; this repo declares none. Zero executed
checks fail. Exit `0` = pass, `1` = check failure, `2` = bad invocation or the
harness itself could not run.

## CI wiring

`.github/workflows/lint-pr.yml` (pull requests) and
`.github/workflows/publish.yml` (push to `main`) both install with
`pnpm install --frozen-lockfile` and then run exactly `pnpm run check`. Neither
workflow names an individual check; `.harness/check.test.mjs` parses both YAML
files and fails when that stops being true.

## Dot directories and the site build

`.harness/` starts with a dot, and `anc` prunes every dot-prefixed directory
before it consults `publish.config.yaml`. The directory is therefore never part
of the site walk, is absent from `content-report.json`, and must never appear in
`exclude`: a pattern matching zero files is a fatal build error. The old
`scripts/**` pattern was deleted for the same reason once `scripts/` moved here.

## Platform and dependencies

Node 22 or newer, Windows or Linux. The runner spawns argv arrays only (no
shell), resolves `git` through `PATHEXT`, normalizes child CRLF to LF, and kills
a timed-out process tree with `taskkill /T` on Windows. The checks add no
dependencies beyond the repo's existing devDependencies (`yaml`,
`remark-parse`, `unified`). Tier A: no waivers, no groups, no `lib/`.
