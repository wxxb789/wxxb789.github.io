# wxxb789.github.io

Source of <https://wxxb789.github.io/> (`undefined noise`). Posts live in
`posts/`, one file per post. `WRITING.md` says how a post is written, `BRIEF.md`
says what a post is for, and `AGENTS.md` is the publish contract. None of the
three is published.

## Generator pin

The site is built by [`wxxb789/anc`](https://github.com/wxxb789/anc), pinned in
`.github/workflows/publish.yml` to the full commit for **v0.0.7**, the release
that sets math at build time and adds the built-in themes, reading components,
and paginated listings. The `uses:` line carries the 40-character
commit, not the tag and not a version range, so a moved tag or a newer release
cannot change what CI builds; the action installs the generator from its own
checkout at that commit. To move the pin, change that line, read the generator's
`CHANGELOG.md` for route and schema changes, run `anc review`, and commit
`.publish-set.json` if the public slug set moved.

## What is published

Only `posts/`. `publish.config.yaml` excludes the repository's root-level
documents (`*.md`); `.github/`, `.harness/`, and the other dot-names are pruned
by the generator before any pattern is consulted, so they need no rule — and a
rule naming them would match zero files and fail the build. The public set is
the slugs listed in `.publish-set.json`; a release build refuses to run when
that file disagrees with what the sources publish.

## Feed

The Atom feed is generated at `/rss.xml`, and `<link rel="alternate">` in every
page head points there. `/feed.xml` serves the same bytes: the workflow copies
the generated file after the build, because GitHub Pages serves static files
only and the generator's `_redirects` map is a Cloudflare Pages convention this
host ignores. A copy rather than an HTML redirect keeps `/feed.xml` valid Atom
for readers that fetch the address directly; it also keeps `rel="self"` pointing
at `/rss.xml`, so both addresses advertise one canonical feed. The smoke job
checks that both URLs return the same document.
