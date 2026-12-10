# Changelog

Notable changes, newest first. Versions follow [Semantic Versioning](https://semver.org/); the package is pre-1.0, so the tool schema may still change in a minor.

## 0.3.3 — 2026-12-10

**No ceiling on the pi version.** `>=1.8.0 <2.0.0` was meant as care, but pi went 1.8.0 → 1.9.0 → (soon) 2.0 in days, and a ceiling turns "might be broken" into "cannot be installed" — for users who update pi quickly, that is the worse failure. The range is now `>=1.8.0`. Compatibility is checked where it can be observed, not asserted at install time.

- The dev dependency follows upstream: `^1.9.0`. All 64 tests and all three e2e scenarios pass on 1.9.0.
- `ci.yml` gained an e2e job, Ubuntu only, that runs the real pi twice: the locked version (what the last release was built against) and `@latest` (what users are running). A failure in the second run means the plugin needs a change, and it should be found here rather than in a session.

## 0.3.2 — 2026-12-10

The package is unchanged. This release exists so the new publish path runs once in public, instead of first running during a release that matters.

- When `npm publish` fails, the workflow now asks the registry whether the version exists — six checks over 30 seconds — rather than reading npm's error text. A re-tag that races an earlier run is no longer a red X on top of a release that did happen.
- Also the reason the workflow changed at all: v0.3.0's first attempt reported success in 18 seconds and published nothing.

## 0.3.1 — 2026-12-10

**Undo now restores bytes, not text.** The record kept the decoded text and re-encoded it on the way back, which is the same thing for UTF-8 and not the same thing at all once a file can be read as GBK: a file judged UTF-8 by mistake would be written back as UTF-8 again, so undo removed the edit and kept the corruption. It now stores the bytes it read and puts them back verbatim — one fewer place where the encoding has to be guessed a second time.

Also makes one refusal tell the truth. A GBK file holding `A3 A0` — the second byte pair for U+3000, which no current encoder emits — decodes but does not round-trip, and used to be reported as "neither UTF-8 nor GBK". That reads as "this tool cannot handle GBK". It now says the file decodes as GBK but would not encode back to the same bytes, and names the likely cause.

## 0.3.0 — 2026-12-10

**GBK.** Until now a GBK file was readable only as replacement characters and refused for edit, which in practice means "this file does not work here". On Windows that is not an edge case.

- Detection is a proof, not a guess: decode as GBK strictly, re-encode, and accept only if the bytes come back identical. Anything that merely decodes is refused as before, because a wrong guess would be written back as corruption.
- The encoder is derived from Node's own ICU decoder instead of a shipped table (~24k entries, built once on the first write, ~30 ms), so it agrees with the decoder that accepted the file by construction. No runtime dependency was added.
- An edit writes the file back in the encoding it had. A character GBK cannot hold — an emoji — is refused with that character named, and nothing is written: the file's encoding is a fact about the file, not a parameter.
- `read` says `· GBK, no emoji` in its header, which is the whole warning budget: 6 tokens, only for GBK files, and it saves a ~2,000-token turn the first time it is right. The resident prompt is unchanged at 487.
- Known corners: one or two GBK characters inside an otherwise ASCII file can be valid UTF-8 by accident and are read that way; U+3000 has two byte pairs, and a file using the second one fails the round trip and stays refused.

Also fixes `npm run audit`, which had pinned a line number in `src/read.ts` that later became blank — the built-in tool rejected the empty `oldText` and the script died. It now picks a unique line from the fixture.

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
