# pi-tiny-better-edit

`read` and `edit` for [pi](https://pi.dev), replaced by an anchor protocol: the model addresses a line by a 3-character hash instead of reproducing the old text, and every refusal comes back with the rows needed to retry.

Both tools cost **475 tokens** of always-on prompt, against 454 for the built-in pair.

```
a1b2│function total(items) {
```

## Why

Re-sending exact old text is the most expensive and most brittle part of an edit: one lost space fails the match, and the retry pays for the same text twice. An anchor is 3 characters. When it no longer resolves, the error carries the current line and a fresh anchor, so the repair is one round trip with no re-read.

Six published plugins do this, but each pays for it in prompt: 1 190 to 4 779 tokens of resident context, mostly in descriptions of tools, modes, and configuration the model rarely needs. This one is the lean version: the same reliability in the model-visible surface, with the complexity pushed into code the model never sees.

## Install

```sh
pi install npm:pi-tiny-better-edit
```

Or load a checkout directly:

```sh
pi -e ./index.ts
```

The extension registers `read` and `edit` under their usual names, shadowing the built-ins.

## read

```
read({ path, offset?, limit?, help? })
```

```
src/cart.ts · 42 lines
kQ9m│import { price } from "./price";
w4kQ│
d2xX│export function total(items) {
```

- The 3 characters before `│` are the anchor. No line numbers: an anchor is the address, so nothing rots when lines shift.
- `offset` is 1-based and also accepts an anchor.
- 2000 lines / 50 KB cap with a continuation hint; a single oversized line keeps its anchor and is replaced as a placeholder.
- Images come back as attachments. Binary, directories, and UTF-16/32 are refused.

## edit

```
edit({ path, edits: [{ from, to?, text?, at? }], undo? })
```

```
edited src/cart.ts (-1 +1)
- kQ9m│  let sum = 0;
+ w4kQ│  let sum = items.reduce((a, b) => a + b.price, 0);
  d2xX│}
```

- `from`/`to` are inclusive anchors; `to` defaults to `from`.
- `text` is content joined by `\n`; empty `text` deletes. `at: "before" | "after"` inserts instead of replacing.
- All edits in one call are resolved against the state you read, then applied bottom-up or not at all. Overlaps are refused before anything is written.
- The diff carries fresh anchors, so a chained edit needs no second read.

## Recovery is in the answer, not the prompt

| what happened | what you get back |
|---|---|
| line moved, content unchanged | applied silently |
| line changed on disk | `E_STALE` + current rows around it |
| anchor never served | `E_UNKNOWN` |
| anchor from another file | `E_FOREIGN` |
| identical lines now ambiguous | `E_AMBIG` + candidates |
| ranges overlap | `E_OVERLAP`, nothing written |
| content identical | `E_NOOP`; three in a row become `E_LOOP` |
| write failed | `E_IO` + `publication: UNKNOWN` |
| `text` still carries a `tag│` prefix | `E_BAD_SHAPE` |

`UNKNOWN` means the write may or may not have landed; read before retrying.

## Bytes

- Line endings are per line and copied from the file: CRLF stays CRLF, LF stays LF, mixed stays mixed. A file that ends without a newline still ends without one.
- BOM is stripped for display and preserved on write.
- Invalid UTF-8 can be read but not edited; UTF-16/32 is refused outright.
- Writes go through a temp file, `fsync`, and `rename`, inside the host's per-file mutation queue.

## Cost

Measured with a real tokenizer (`tiktoken`, o200k) on real tool executions, not character estimates:

| | this plugin | built-in |
|---|---:|---:|
| resident prompt (read + edit) | **475** | 454 |
| `read`, 173-line file | 2,277 | 1,702 |
| `edit` args, one line | 46 | 54 |
| `edit` result | 56 (diff with new anchors) | 26 (no information) |

```sh
npm run audit      # reproduces the table
```

The anchors cost **+3.3 tokens per line read**. What that buys is the round after a mistake:

| one-line edit | this plugin | built-in |
|---|---:|---:|
| trusted success, no look back | ≈2,380 | **≈1,780** |
| then re-read to verify | **≈2,380** | ≈3,480 |
| target line changed under you | **≈2,460** | ≈3,550 |

(Anchor strings are hashes, so their token counts wobble by a couple; the figures are rounded.)

So: if your model never re-reads and never misses, the built-in is 596 tokens cheaper. One look back per three edits and the anchors pay for themselves about three times over — which is what usually happens, because the built-in's success message is `Successfully replaced 1 block(s).` and its failure message is `Could not find the exact text...`, and neither tells the model anything.

## Measured on a real model

Five tasks, five runs each, pi 1.8.0 with `read`/`edit` as the only tools, counting every prompt token the model actually received (`input + cacheRead`, because this gateway's prefix caching reports hits erratically). Median of the five runs:

| task | built-in | this plugin | |
|---|---:|---:|---|
| one line, 22-line file | **4,747** | 5,068 | +321 |
| one line, 96-line file | **5,754** | 6,772 | +1,018 |
| rename a symbol across the file | 8,161 (3 calls) | **6,095** (2) | **−2,066** |
| delete one line | **4,687** | 4,959 | +272 |
| **target line changed after the read** | 18,265 (6 calls, 3/5 correct) | **9,381** (3 calls, 5/5) | **−8,884** |
| total | 41,614 | **32,275** | **−9,339 (−22%)** |

The shape is the whole trade. A single small edit costs a few hundred tokens more, because every row of the read stays in context and is re-sent on each turn. Changes that need more than one call, or that happen after the file moved, cost a thousand to nine thousand less.

The last row is the design in one task. The harness reads the file through the model, then rewrites the target line just before the model's first edit, so both modes act on a file that no longer matches what they saw. The built-in can only say:

> `Could not find the exact text in cart.ts. The old text must match exactly including all whitespace and newlines.`

No location, no current content — so the model guesses offsets (one run guessed 150 in a 100-line file), re-reads, and in the worst run spent 16 calls and 85,210 tokens without finishing. Here the same mistake costs one retry, because `E_STALE` prints the rows that changed along with their fresh anchors:

```
E_STALE: the line at 32k changed since you read it.
Retry with the fresh anchor printed below; no re-read is needed.
 pd7│  const fee = 4;
```

Caveats, stated plainly: n=5 per cell, one small model (`sensenova-6.8-flash-lite` behind a local gateway), 22- and 96-line files. The per-run spread is wide in the last row (built-in 12,657–85,210; plugin 9,212–10,195), so the totals above are medians, not means. `npm run ab` reproduces it with your own `.testkey`; `--runs`, `--task`, `--mode` narrow it down.

## What this deliberately does not do

No MVCC or SQLite state, no formatter-drift rebase, no auto-read, no `grep`/`write` takeover, no copy/move/outline tools, no line-ending configuration, no automatic indentation repair (reported, never corrected). Anchors live in process memory: a restart means reading again, which the context loss already requires.

## Concurrent writers

`withFileMutationQueue` serialises calls inside one pi process; it cannot see a second agent, or your editor, doing the same thing. Two processes can read v1, both pass their stale checks, and the second write silently drops the first — no error anywhere, which is the worst possible outcome.

Every edit therefore holds a lock file for the whole read → resolve → write window. Locks live in the OS temp directory, keyed by a hash of the absolute path, so nothing appears next to your files and every process of this user sees them. A lock older than 15 s is treated as a dead holder and stolen; a busy one makes the edit wait up to 3 s, then fail with `E_IO` and `lock: TIMEOUT`, having written nothing.

`test/lock.test.mjs` runs three processes counting through the lock — read, sleep, write — and asserts the total is exact. Without the lock that test loses updates.

## Indentation drift

`text` is written exactly as sent, so a replacement that keeps the words and drops the leading whitespace unindents the file — and the model has no reason to look again. Success now carries a note:

```
! indentation changed on line 12: "    " → ""
```

Only 1:1 replacements are compared, at most 3 notes per reply. A range whose line count changed is a reshape — pulling a statement into an `if` — and its indentation is supposed to move, so it is left alone. Nothing is rewritten: the note is there so the next turn knows, and it costs no prompt tokens.

## Development

```sh
npm run check      # tsc --noEmit + node --test test/*.test.mjs
npm run audit      # token table, real tokenizer, real tool runs
npm run ab         # real model, both modes, 5 runs per task
npm run e2e        # real pi, scripted model: read → edit, stale repair, chained edit
```

`npm run e2e` needs the pi binary in `./pi` (or `PI_BIN=/path/to/pi`). It runs pi against a local mock endpoint that reacts to what the tools actually return, so it fails if the extension does not load, the schema is rejected, or an anchor does not round-trip. `npm run ab` needs `.testkey` with `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` (gitignored) and spends real tokens. `scripts/stale.ts` is the A/B-only extension that fakes the concurrent edit. `scripts/measure-tokens.mjs` is the older chars/4 estimate, kept only to show how wrong that estimator is.

Releases: `npm version patch && npm publish --access public`. `prepublishOnly` runs `npm run check` first, and `files` keeps tests, scripts and docs out of the tarball — the package ships `index.ts`, `src/`, README and LICENSE, which is all pi loads.

`npm login` once (or set `//registry.npmjs.org/:_authToken=...` in `~/.npmrc` for CI), then publish. If your npm account has two-factor auth on writes, `npm publish` asks for the one-time code, or you pass `--otp=123456`.

`.github/workflows/publish.yml` publishes on a `v*` tag through npm **trusted publishing** (OIDC + provenance), so no npm token is stored in GitHub. It needs one entry on npmjs.com — the package → Settings → Trusted publishing → GitHub Actions, with organization `moonqianqiu`, repository `pi-tiny-better-edit`, workflow `publish.yml`. Until that entry exists npm refuses the exchange, so the manual `npm publish` above stays the working path. Either way, note your local registry may be a mirror: check with `--registry=https://registry.npmjs.org`.

CI runs on Ubuntu and Windows (`.github/workflows/ci.yml`). It cannot use `actions/checkout`: this repository stores objects as SHA-256, and the runner asks the server for a 64-character commit id, which it will not serve (`couldn't find remote ref …`). The workflow inits the workspace with `git init --object-format=sha256` and fetches the branch by name instead.

`docs/design.md` holds the full design: the protocol, the correctness model, the audit of pi 1.8.0's built-ins, and why each token is in the prompt.

MIT.
