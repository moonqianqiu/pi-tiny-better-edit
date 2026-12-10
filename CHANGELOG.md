# Changelog

Notable changes, newest first. Versions follow [Semantic Versioning](https://semver.org/); the package is pre-1.0, so the tool schema may still change in a minor.

## 0.2.1 — 2026-12-10

Documentation only: the benchmark claim was too generous, and the README said so less clearly than it should.

- Re-ran the five-task suite on a stronger model (`deepseek-flash`): 42,331 → 32,292 (−24%), but the built-in no longer *fails* the stale cell — it passes 5/5 by spending 5.6 calls instead of 3.0. The advantage there is cost, not correctness.
- Outside that cell the two pairs are 23,878 against 22,758 (−4.7%), so 89% of the saving comes from recovery. README now reads "same price on ordinary edits, cheaper when something has already gone wrong" instead of implying a uniform discount.
- `docs/bench.md` carries both tables and the caveats; `docs/design.md` keeps only the inference, so the numbers have one home.

## 0.2.0 — 2026-12-10

`edit({ help: true })` now works, plus a cleanup pass with no behaviour change.

- **Fixed:** `help` was accepted by `read` but missing from `edit`'s JSON schema, so a model could not ask for the manual through `edit` even though the handler and the docs said it could. The property costs 12 prompt tokens; the resident total is now **487** against the built-in 454.
- Dead code removed: `byTag` (exported and imported, never called), `isToolError` (never used). `normalizeInputPath`, `hash32` and `ANCHOR_SPACE` are no longer exported — nobody outside their modules used them.
- "An empty file still has one addressable row" moved to `bytes.withVirtualEmptyLine`, and `edit` (both the edit path and `undo`) now uses it instead of repeating the ternary. One definition of "empty", instead of three.
- `edit`'s lock callback was indented one level too shallow; realigned. `eolNote` became `eolShiftNote()`, `attempts` reuses the lookup it already had, and `DiffRender.truncated` is now reported in `details` instead of being computed and dropped.
- `snapshot.ts` uses `joinLines` instead of two hand-rolled concatenation loops.
- Tests: the `workspace`/`rowsOf`/`plain` helpers that three files each defined now live in `test/helpers.mjs`.

## 0.1.3 — 2026-12-09

Documentation split, a Chinese README, and the first release published by CI.

- `README.md` now answers only "should I install this". The measurement method and both token tables moved to `docs/bench.md`; scripts, CI and publishing moved to `docs/development.md`.
- `README.zh-CN.md`: full Chinese version.
- `package.json` description corrected from 467 to 475 tokens — the number has been 475 since the indentation rule entered the prompt.
- `package-lock.json`: all 123 entries resolved against `registry.npmmirror.com`, so `npm ci` failed on CI with `EALLOWREMOTE`. Hosts rewritten to `registry.npmjs.org`; integrity hashes unchanged.
- Published by `publish.yml` through npm trusted publishing (OIDC) with a SLSA provenance attestation, replacing the manual token.

## 0.1.2 — 2026-12-09

- **Indentation drift is reported.** A 1:1 replacement whose leading whitespace differs from the line it replaces appends `! indentation changed on line N: "    " → ""` to the success reply. The bytes written are still exactly the ones sent; reshapes (a range whose line count changed) are not compared; at most 3 notes print. No prompt cost.
- `E_ENCODING` now carries a `next` hint for UTF-16/32 files and for invalid UTF-8.

## 0.1.1 — 2026-12-09

- **Cross-process lock** over the whole read → resolve → write window. `withFileMutationQueue` only serialises one pi process; two agents could read the same version and silently drop one write. A busy lock waits up to 3 s, then fails with `E_IO` and `lock: TIMEOUT` having written nothing; a lock older than 15 s is treated as abandoned.
- **Real-byte test suite**: mixed CRLF/LF terminators, BOM, a 2500-line file with a continuation hint, a 60 KB line as a placeholder that stays editable, PNG as an attachment, NUL bytes refused, GBK readable but not editable.
- Windows and Ubuntu CI, and the A/B harness behind the numbers in `docs/bench.md`.

## 0.1.0 — 2026-12-09

First public release.

- `read` and `edit` replaced by a 3-character anchor protocol (base32, lowercase, `i l o u` removed), 475 tokens of resident prompt against 454 for the built-in pair.
- Fail-closed recovery: `E_STALE`, `E_UNKNOWN`, `E_FOREIGN`, `E_AMBIG`, `E_OVERLAP`, `E_BAD_SHAPE`, `E_ENCODING`, `E_NOOP`/`E_LOOP`, `E_IO` with `publication: UNKNOWN`. Every rejection carries the rows and fresh anchors needed to retry, so recovery costs a round trip instead of a re-read.
- Per-line terminators copied from the file (CRLF stays CRLF, LF stays LF, mixed stays mixed), BOM preserved, atomic writes through a temp file, `fsync` and `rename`.
- `help: true` returns the full manual on demand, so long explanations cost nothing until asked for.
