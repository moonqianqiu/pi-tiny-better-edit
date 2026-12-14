# pi-tiny-better-edit

[![ci](https://github.com/moonqianqiu/pi-tiny-better-edit/actions/workflows/ci.yml/badge.svg)](https://github.com/moonqianqiu/pi-tiny-better-edit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pi-tiny-better-edit)](https://www.npmjs.com/package/pi-tiny-better-edit)
[![license](https://img.shields.io/npm/l/pi-tiny-better-edit)](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/LICENSE)

`read` and `edit` for [pi](https://pi.dev), replaced by an anchor protocol: the model addresses a line by a 3-character hash instead of reproducing its old text, and every refusal comes back with the rows needed to retry.

Both tools cost **595 tokens** of always-on prompt, against 454 for the built-in pair. The delta covers the plain-read flag and its discipline, the `offset` type contract, and the read/edit behavior notes; the measured split is in [docs/bench.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/bench.md).

```
y5r│        return 1;
```

English · [中文](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/README.zh-CN.md)

## Why

Re-sending exact old text is the most expensive and most brittle part of an edit: one lost space fails the match, and the retry pays for the same text twice. An anchor is 3 characters. When it no longer resolves, the error carries the current line and a fresh anchor, so the repair is one round trip with no re-read.

Six published plugins do this, but each pays for it in prompt: 1 190 to 4 779 tokens of resident context, mostly in descriptions of tools, modes, and configuration the model rarely needs. This one is the lean version: the same fail-closed edits in the model-visible surface, with the complexity pushed into code the model never sees.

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
read({ path, offset?, limit?, anchors?, help? })
```

```
src/cart.ts · 42 lines
k9m│import { price } from "./price";
w4k│
d2x│export function total(items) {
```

- The 3 characters before `│` are the anchor. No line numbers: an anchor is the address, so nothing rots when lines shift.
- Anchors are scoped to one session and one file: the same text in two files gets different anchors, so one file's anchor is refused on another (`E_FOREIGN`) instead of landing on a line that merely has the same text.
- `offset`: a JSON number is a 1-based line, and so is a string holding only a number (`"2"`, `"2.0"`, `" 4 "`) — unless that string is a live anchor of this file or an anchor of another one, which is looked up and wins. Prefer a plain number and leave strings for anchors. Any other string is a 3-character anchor. A full row works too — a leading `+ ` diff marker is ignored; the text before `│` must be exactly 3 characters.
- 2000 lines / 50 KB cap with a continuation hint; a single oversized line keeps its anchor and is replaced as a placeholder.
- Images come back as attachments, fitted to the model's own limits (an oversized one is resized and the row says by how much; a model that cannot see images still gets the file). Binary, directories, and UTF-16/32 are refused.

## edit

```
edit({ path, edits: [{ from, to?, text?, at? }], undo? })
```

```
edited src/cart.ts (-1 +1)
- k9m│  let sum = 0;
+ w4k│  let sum = items.reduce((a, b) => a + b.price, 0);
  d2x│}
```

- `from`/`to` are inclusive anchors; `to` defaults to `from`.
- A range is checked as a whole: if a line between `from` and `to` was inserted, removed, or rewritten since the read, the edit is refused with `E_STALE` and that window — replacing lines you never read is not silent.
- A range also has to be served end to end. Reading 1–100 and then 201–300 leaves 101–200 in the snapshot but never in context; a range over that gap is refused the same way, with the window to read first. An `at` insertion is exempt: it replaces nothing, so only the anchor it names has to be served.
- `text` is content joined by `\n`; empty `text` deletes. `at: "before" | "after"` inserts instead of replacing, with the new lines taking the anchor line's ending.
- All edits in one call are resolved against the state you read, then applied bottom-up or not at all. Overlaps are refused before anything is written.
- The diff carries fresh anchors, so a chained edit needs no second read.
- `undo: true` reverts this session's last edit of that file, refused if the file changed since. Undo records are session-local and bounded (64 files / 64MB); older files can lose their undo, while the edit that just succeeded is always kept.
- In the TUI the edit line draws its own title and the full receipt, the way the built-in edit does; collapsed density is left to a compacting plugin rather than decided here.

## When something is wrong

| what happened | what you get back |
|---|---|
| line moved, content unchanged | applied silently |
| line changed on disk, or inside the edited range | `E_STALE` + current rows around it |
| part of the range was never served | `E_STALE` + the window to read first |
| anchor never served | `E_UNKNOWN` |
| anchor from another file | `E_FOREIGN` |
| identical lines now ambiguous | `E_AMBIG` + candidates |
| ranges overlap | `E_OVERLAP`, nothing written |
| content identical | `E_NOOP`; three in a row become `E_LOOP` |
| write failed | `E_IO` + `publication: UNKNOWN` |
| `text` still carries a `tag│` prefix | `E_BAD_SHAPE` |

`UNKNOWN` means the write may or may not have landed; read before retrying. `help: true` returns the full manual on demand — that is where the long explanations live, so they cost nothing until asked for.

## Bytes

- Line endings are per line and copied from the file: CRLF stays CRLF, LF stays LF, mixed stays mixed. A 1:1 replacement gives each line back its own ending, and an inserted line copies the ending of the line it sits beside. The tool does not add or remove a final newline on its own; inserting after the last line preserves whether that line was terminated, and deleting the last line removes that line and its terminator, so the new last line's ending decides the file's final byte.
- BOM is stripped for display and preserved on write.
- GBK files that survive a byte-for-byte round trip are read as Chinese and written back as GBK; the read header says `· GBK, no emoji`. A GBK file that does not round-trip (for example the alternate byte pair for U+3000) or a UTF-8 BOM over a GBK body is still shown, but the header says `not UTF-8` or `BOM · not UTF-8` and edit refuses with the reason. A character GBK has no bytes for is refused and named, never re-encoded — the file's encoding is a fact about the file, not a parameter. UTF-16/32 is refused outright; bytes that are neither UTF-8 nor GBK are shown with `not UTF-8` but cannot be edited.
- Writes go through a temp file, `fsync`, and `rename`, inside the host's per-file mutation queue.

## Cost

Real tokenizer, real tool executions — not character estimates:

| | this plugin | built-in |
|---|---:|---:|
| resident prompt (read + edit) | **595** | 454 |
| `read`, 173-line file | 2,336 | 1,764 |
| `read`, 173-line file, `anchors: false` | 1,774 | 1,764 |
| `edit` args, one line | 47 | 71 |

Anchors cost +3.3 tokens per line read — unless you decline: `read({anchors: false})` returns the built-in's plain shape, and the rows it prints just have to be read again with anchors before they can be edited. Five tasks, five runs each, two models: **41,614 → 32,275** on a small model, **42,331 → 32,292** on `deepseek-flash`. But the honest shape of that number: on ordinary edits the two pairs cost about the same (−4.7% across four tasks), and 89% of the saving comes from one cell — "the target line changed after the read". The built-in answers that with `Could not find the exact text...`, so the model guesses, fails, re-reads, and pays for its whole conversation again, 5.6 calls per run even on a strong model; an anchor refusal carries the current row, so it takes a retry. Method, tables and caveats: [docs/bench.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/bench.md). Reproduce with `npm run audit` and `npm run ab`.

## When this is the wrong tool

- **One small edit, then done.** The rows a read prints stay in context and are re-sent every later turn. Open a file, change one line, stop — the built-in is a few hundred tokens cheaper (≈4,750 vs ≈5,070 on a 22-line file).
- **Reading a lot, editing almost nothing.** Use `anchors: false` and pay the built-in's price. Understanding a project, checking what a file does, skimming before a decision: nothing there needs an address.
- **A file you will never edit.** Same flag; the protocol has nothing to offer.

The rule of thumb the suite supports: this plugin wins when a read is followed by two or more edits. Below that you are buying addresses nobody spends.

## Indentation drift

`text` is written exactly as sent, so a replacement that keeps the words and drops the leading whitespace unindents the file. Success carries a note:

```
! indentation changed on line 12: "    " → ""
```

Only 1:1 replacements are compared, at most 3 notes per reply, and nothing is rewritten — an intentional dedent and a forgotten indent look identical to a tool, so it reports and lets you decide. Reshapes (a range whose line count changed) are not compared.

## Concurrent writers

`withFileMutationQueue` only serialises calls inside one pi process; a second agent, or another program writing the same file, can read the same version and lose to a silent overwrite. Every edit therefore holds a lock file in the OS temp directory for the whole read → resolve → write window: a busy lock waits up to 3 s, then fails with `E_IO` and `lock: TIMEOUT` having written nothing. A lock older than 15 s is stolen only when its recorded PID is gone; a live holder is never displaced. The lock is cooperative: another process of this plugin honours it, but an editor or formatter that does not take it can still race. Details in [docs/design.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/design.md).

## What this deliberately does not do

No MVCC or SQLite state, no formatter-drift rebase, no auto-read, no `grep`/`write` takeover, no copy/move/outline tools, no line-ending configuration, no automatic indentation repair. Anchors live in process memory: a restart means reading again, which the context loss already requires.

## When another plugin fits better

This plugin stays at two tools and no state on purpose. If you need more, the honest answer is another plugin, not a patch here:

- **Outline, auto-read, persistent undo, leases, `cat`/`grep` output with anchors** — [pi-better-edit](https://www.npmjs.com/package/pi-better-edit).
- **Line numbers in the output, `LINE#HASH`, a 3-way merge when an anchor is stale** — [pi-hashline-edit](https://www.npmjs.com/package/pi-hashline-edit).
- **`grep` that returns editable anchors, `outline`, `copy`/`move`, `replace`** — [pi-hashline-edit-pro](https://www.npmjs.com/package/pi-hashline-edit-pro).
- **Output budgets that scale with the context window, `grep` anchors, a command after the edit** — [@criogaid/pi-hashline-edit](https://www.npmjs.com/package/@criogaid/pi-hashline-edit).
- **PDF/ZIP/URL/SQLite as readable resources, multi-file preflight** — [@pi-kaush/pi-better-read-edit](https://www.npmjs.com/package/@pi-kaush/pi-better-read-edit).

The full comparison, including what each one charges in resident prompt tokens: [docs/plugins.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/plugins.md).

## Further reading

- [docs/design.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/design.md) — the protocol, the correctness model, and why each token is in the prompt (Chinese); it opens with a map of the rest
- [docs/decisions.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/decisions.md) — every road taken, the road not taken, and what would make us turn back
- [docs/risks.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/risks.md) — the bets that are still unproven, and the signal that would settle each one
- [docs/plugins.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/plugins.md) — the six comparable plugins: what we borrowed, what we refused
- [docs/testing.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/testing.md) — what each layer of testing proves, and the real bugs it caught
- [docs/bench.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/bench.md) — measurement method and every caveat
- [docs/audit-pi-1.8.0.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/audit-pi-1.8.0.md) — line-by-line comparison with pi's built-in `read` / `edit`; the 1.10.0 check covers the renderer hooks only
- [docs/development.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/development.md) — scripts, CI, and publishing
- Self-audit records (historical, not updated): [2026-12-10](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/audit-2026-12-10.md), [2026-12-11](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/audit-2026-12-11.md), [2026-12-13](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/audit-2026-12-13.md)
- [CHANGELOG.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/CHANGELOG.md) — what changed, version by version

MIT.
