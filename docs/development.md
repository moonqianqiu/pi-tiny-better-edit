# Development

Maintainer notes. If you only want to use the plugin, the [README](../README.md) is the whole story.

## Settling a behaviour question

When a rule could go two ways — does a bare `\r` end a line, does `at: "after"` mean anything on an empty file, does a negative `limit` trim from the end — the answer is not whichever reading sounds tidiest. Look it up, in this order, and say in the commit which one you found:

1. **The built-in tool.** `node_modules/@earendil-works/pi-coding-agent/dist/core/tools/` is what this plugin replaces: `read.js` (and `selectLinesFromBuffer`), `edit.js`, `edit-diff.js` (`normalizeToLF`). Diverging from it needs a reason, and the reason is usually cost — it can hand the model a `\r`, we cannot.
2. **The other anchor plugins.** [plugins.md](plugins.md) records what they chose, including the ones that rejected something we kept (`eol: AUTO|LF|CRLF|CR`) and the ones that refuse more than we do (no embedded CR/LF in a new line).
3. **Then decide, and write down what would reverse it** — [decisions.md](decisions.md) for a choice with a live alternative, [design.md](design.md) (§4.5 and the limits table) for a fact about files.

Guessing tends to produce a third behaviour nobody else has, which is worse than following either camp. `read` kept a bare `\r` inside the line for a while; the built-in `edit` treats it as an ending, `edit-pro` documents lone-CR endings as real lines, and copying one of our rows back turned one line into two.

## Scripts

```sh
npm run build      # tsc → dist/ (gitignored; `prepare` runs it, so most commands get it free)
npm run check      # tsc --noEmit + a build + node --test test/*.test.mjs (against dist/)
npm run audit      # token table: real tokenizer, real tool runs, no network
npm run prefixes   # what a per-row address costs, against the shapes others print
npm run ab         # real model, both modes, 5 runs per task
npm run probe:flags # real model: does it take read({anchors:false}) when only reading? (PROBE_DEBUG=1 dumps the turns that skip it)
npm run e2e        # real pi, scripted model: read → edit, stale repair, chained edit
```

`npm run check` is what CI runs and what `prepublishOnly` gates on. Tests live in `test/`: `core` (anchors, apply, overlap), `resolve` (rebase, ambiguity, staleness), `tools` (both tools end to end against temp files), `edge` (empty file, no trailing newline, oversized line), `lock` (three processes counting through the lock), `real` (real bytes on a real disk: mixed CRLF/LF, BOM, 2500 lines, PNG, NUL, GBK, indentation drift).

`npm run e2e` spawns a real pi against a local mock endpoint that reacts to what the tools actually return, so it fails if the extension does not load, the schema is rejected, or an anchor does not round-trip. It uses the pi CLI from the dev dependency (`@earendil-works/pi-coding-agent`), run through the current node so it works on Windows too; `PI_BIN=/path/to/pi` overrides it. No local pi checkout is needed.

`npm run ab` needs `.testkey` in the repo root (gitignored):

```
LLM_BASE_URL=...
LLM_API_KEY=...
LLM_MODEL=...
```

`scripts/stale.ts` is the A/B-only extension that fakes the concurrent edit; `scripts/token-audit.mjs` and `scripts/ab.mjs` are the measurement harnesses described in [bench.md](bench.md).

## Release

```sh
npm version patch          # bumps package.json and package-lock.json
git push --follow-tags     # or push the commit, then the tag
npm publish --access public
```

`prepublishOnly` runs `npm run check` first, and `files` keeps tests, scripts and docs out of the tarball — the package ships `dist/`, `README.md` and `LICENSE`, which is all pi loads.

**The package ships compiled JavaScript, not TypeScript.** `src/` is the only source and stays in git; `npm run build` emits `dist/` (`dist/index.js` plus `dist/src/`), and that output is gitignored and built by `prepare` — so `npm ci`, `npm pack`, `npm publish` and `pi install github:...` all get a fresh build without anyone remembering to run one. Tests and the measurement scripts import `dist/`, so a green suite means the artefact people install is the artefact that was tested.

Source maps are built (`sourceMap` + `inlineSources`, so each map carries the TypeScript it came from) but **not published**: `files` takes `dist/**/*.js` only. Node reads a `.map` only under `--enable-source-maps`, and pi's `cli.js` sets neither that flag nor `setSourceMapsEnabled`, so the 18 maps were 63% of `dist/` (235 kB of 372 kB) with no reader. Keeping them out of the tarball puts the package at 22 files / 56.5 kB instead of 40 / 125.8 kB, while a checkout still maps cleanly under `node --enable-source-maps`. The trade: someone who runs pi with that flag on an installed copy gets frames in `dist/*.js`.

`pi -e ./dist/index.js` loads a local build; `pi -e ./index.ts` still works in this checkout because pi transpiles TypeScript itself, but it exercises the source, not the artefact. To check exactly what users install, unpack the tarball and point the e2e suite at it:

```sh
npm pack --pack-destination /tmp && tar -xzf /tmp/pi-tiny-better-edit-*.tgz -C /tmp
PI_EXT=/tmp/package/dist/index.js npm run e2e
```

`npm login` once (or set `//registry.npmjs.org/:_authToken=...` in `~/.npmrc`), then publish. If your account has two-factor auth on writes, `npm publish` asks for a one-time code, or pass `--otp=123456`.

**Check the real registry, not your mirror.** A machine configured against `registry.npmmirror.com` will report a stale `latest` for minutes, and in bad cases serve a placeholder tarball. Verify with `--registry=https://registry.npmjs.org`.

### Publishing from CI, without a token

`.github/workflows/publish.yml` publishes on a `v*` tag through npm **trusted publishing** (OIDC + `--provenance`), so no npm token is stored in the repository.

It needs one entry on npmjs.com, once: the package → **Settings → Trusted publishing → GitHub Actions**, with

- organization / user `moonqianqiu`
- repository `pi-tiny-better-edit`
- workflow filename `publish.yml`
- **Allow npm publish** checked. (Without it, `npm publish` only creates a *staged* version that needs a human `npm stage approve`.)

Then:

```sh
git tag v0.1.3 && git push origin v0.1.3
```

The workflow installs the latest npm — Node 22 ships npm 10, which cannot perform the OIDC exchange — and publishes with provenance. Before `npm ci` it refuses a tag that does not match `package.json`'s `version`: npm publishes the file's version, not the tag's, so a mismatch would leave a registry version no tag points at.

Until that entry exists, npm refuses the exchange with a 404/401 and the run goes red. The manual `npm publish` path above stays valid either way.

### Release notes

`.github/workflows/release.yml` writes the GitHub release body from the tag's own CHANGELOG section (read through the contents API — no checkout, because the repository is SHA-256), then ends it with `Full Changelog: https://github.com/<repo>/compare/<previous>...<tag>`. The predecessor is the tag just below this one in **version** order, not commit order, so a backfilled release still points at its real predecessor. A tag with no section in the changelog falls back to `--generate-notes`.

Re-running it with `overwrite` rewrites an existing release — that is also the way an older release picks up the current footer:

```
Actions -> release -> Run workflow -> tag=v0.5.0, overwrite=true
```

## CI

`ci.yml` runs `npm run check` on Ubuntu and Windows, then `npm run e2e` on both platforms — once each, against `@latest`. Only the latest: pi updates land quickly, users are on it, and this repo carries no shims for older pi, so a second run against the lockfile would repeat the same code whenever the lock is current, and at best prove a promise that is not being made.

One consequence is worth knowing before chasing a red run: locally, `npm ci` installs pi from the lockfile, so green here and red there means the difference is pi. The step prints `pi --version` first for exactly that reason, and `npm i -D @earendil-works/pi-coding-agent@latest` is how you reproduce the failure on your own machine.

It cannot use `actions/checkout`. This repository stores objects as SHA-256, so a commit id is 64 hex characters, and the runner asks the server for a shallow fetch of that id — which the server will not serve (`fatal: couldn't find remote ref <64-char id>`). The workflow therefore builds the workspace by hand:

```sh
git init --object-format=sha256 .
git remote add origin "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git"
git fetch --depth=1 origin "$GITHUB_REF_NAME"
git checkout --detach FETCH_HEAD
```

`actions/setup-node@v5` is used because v4 targets Node 20, which GitHub now force-runs on Node 24 and reports as deprecated on every job.

## Repository notes

- `.gitattributes` pins `* text=auto eol=lf`; the byte tests in `test/real.test.mjs` construct their own CRLF fixtures, so they do not depend on checkout settings.
- `pi/` (a local pi checkout, no longer needed by anything), `node_modules/`, and `.testkey` are gitignored.
- `docs/` is not published, so links from `README.md` to `docs/` use absolute GitHub URLs to work on the npm page too.
