# pi-tiny-better-edit

`read` and `edit` for [pi](https://pi.dev), replaced by an anchor protocol: the model addresses a line by a 3-character hash instead of reproducing the old text, and every refusal comes back with the rows needed to retry.

Both tools cost **514 tokens** of always-on prompt, against 534 for the built-in pair.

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

```
read   154 tok   (built-in 170)
edit   360 tok   (built-in 364)
total  514 tok   (built-in 534)
```

`npm run measure` loads the extension exactly as pi does and counts name + description + snippet + guidelines + JSON schema at 4 chars/token — the same estimator used for the comparison table in `docs/design.md`.

## What this deliberately does not do

No MVCC or SQLite state, no formatter-drift rebase, no auto-read, no `grep`/`write` takeover, no copy/move/outline tools, no line-ending configuration. Anchors live in process memory: a restart means reading again, which the context loss already requires.

## Development

```sh
npm run check      # tsc --noEmit + node --test test/*.test.mjs
npm run measure    # resident prompt cost
npm run e2e        # real pi, scripted model: read → edit, stale repair, chained edit
```

`npm run e2e` needs the pi binary in `./pi` (or `PI_BIN=/path/to/pi`). It runs pi against a local mock endpoint that reacts to what the tools actually return, so it fails if the extension does not load, the schema is rejected, or an anchor does not round-trip.

`docs/design.md` holds the full design: the protocol, the correctness model, the audit of pi 1.8.0's built-ins, and why each token is in the prompt.

MIT.
