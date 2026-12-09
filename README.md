# pi-tiny-better-edit

`read` and `edit` for [pi](https://pi.dev), replaced by an anchor protocol: the model addresses a line by a 3-character hash instead of reproducing the old text, and every refusal comes back with the rows needed to retry.

Both tools cost **467 tokens** of always-on prompt, against 454 for the built-in pair.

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
| resident prompt (read + edit) | **467** | 454 |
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

Four tasks, three runs each, pi 1.8.0 with `read`/`edit` as the only tools, counting every prompt token the model actually received:

| task | built-in | this plugin |
|---|---:|---:|
| one line, 22-line file | **4,740** | 5,093 |
| one line, 96-line file | **5,776** | 6,574 |
| rename a symbol across the file | 8,829 (3.0 tool calls) | **5,984** (2.0) |
| delete one line | **4,654** | 4,949 |
| total, all 12 runs correct | 23,999 | **22,600** |

The shape of that table is the whole trade: a single small edit costs a few hundred tokens more, because every row of the read stays in context and is re-sent on each turn. A change that needs more than one call costs a thousand less, because the model stops needing a second look.

The plugin's per-run spread is visibly tighter (4,830–4,892 on the 22-line task where the built-in ranged 4,452–4,533): the model is choosing between the same two calls every time instead of composing exact old text.

Caveats, stated plainly: n=3 per cell, one small model (`sensenova-6.8-flash-lite` behind a local gateway), 22- and 96-line files. Only the rename difference is outside the noise. `npm run ab` reproduces it with your own `.testkey`.

## What this deliberately does not do

No MVCC or SQLite state, no formatter-drift rebase, no auto-read, no `grep`/`write` takeover, no copy/move/outline tools, no line-ending configuration. Anchors live in process memory: a restart means reading again, which the context loss already requires.

## Development

```sh
npm run check      # tsc --noEmit + node --test test/*.test.mjs
npm run audit      # token table, real tokenizer, real tool runs
npm run ab         # real model, both modes, 3 runs per task
npm run e2e        # real pi, scripted model: read → edit, stale repair, chained edit
```

`npm run e2e` needs the pi binary in `./pi` (or `PI_BIN=/path/to/pi`). It runs pi against a local mock endpoint that reacts to what the tools actually return, so it fails if the extension does not load, the schema is rejected, or an anchor does not round-trip. `npm run ab` needs `.testkey` with `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` (gitignored) and spends real tokens. `scripts/measure-tokens.mjs` is the older chars/4 estimate, kept only to show how wrong that estimator is.

`docs/design.md` holds the full design: the protocol, the correctness model, the audit of pi 1.8.0's built-ins, and why each token is in the prompt.

MIT.
