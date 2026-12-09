# Benchmarks

Two measurements: what the tools cost in tokens (real tokenizer, real executions), and what a real model spends to finish a task (five tasks, five runs each). Both are reproducible from this repository. Everything here is a point estimate from a small sample — read the caveats before quoting a number.

The headline is in the [README](../README.md): **475 resident tokens against 454**, and **−22% total** across the five-task suite. The rest of this file is how those two numbers were made.

## 1. Resident prompt and payload

`npm run audit` tokenizes the tool definitions with `tiktoken` (`o200k`) and runs both tool pairs against a real temp file, so the argument and result counts come from actual calls, not from dividing characters by four.

| | this plugin | built-in |
|---|---:|---:|
| resident prompt (read + edit) | **475** | 454 |
| `read`, 173-line file | 2,277 | 1,702 |
| `edit` args, one line | 46 | 54 |
| `edit` result | 56 (diff with new anchors) | 26 (no information) |

The 21-token difference is the price of the protocol: the built-in describes `oldText`/`newText`; this one describes `from`/`to`/`text`/`at` and a three-character anchor.

Reading costs **+3.3 tokens per line**, because three characters plus `│` travel on every row. What that buys is the round after a mistake:

| one-line edit | this plugin | built-in |
|---|---:|---:|
| trusted success, no look back | ≈2,380 | **≈1,780** |
| then re-read to verify | **≈2,380** | ≈3,480 |
| target line changed under you | **≈2,460** | ≈3,550 |

Anchor strings are hashes, so their token counts wobble by a couple; the figures are rounded. The break-even is one look back per three edits — which is what usually happens, because the built-in's success message is `Successfully replaced 1 block(s).` and its failure message is `Could not find the exact text...`, and neither tells the model anything.

## 2. A real model, five tasks

pi 1.8.0 with `read`/`edit` as the only tools, five runs per cell, counting every prompt token the model actually received (`input + cacheRead`, because this gateway's prefix caching reports hits erratically). Median of the five runs:

| task | built-in | this plugin | |
|---|---:|---:|---|
| one line, 22-line file | **4,747** | 5,068 | +321 |
| one line, 96-line file | **5,754** | 6,772 | +1,018 |
| rename a symbol across the file | 8,161 (3 calls) | **6,095** (2) | **−2,066** |
| delete one line | **4,687** | 4,959 | +272 |
| **target line changed after the read** | 18,265 (6 calls, 3/5 correct) | **9,381** (3 calls, 5/5) | **−8,884** |
| total | 41,614 | **32,275** | **−9,339 (−22%)** |

The shape is the whole trade. A single small edit costs a few hundred tokens more, because every row of the read stays in context and is re-sent on each turn. Changes that need more than one call, or that happen after the file moved, cost a thousand to nine thousand less.

### The last row

The harness reads the file through the model, then rewrites the target line just before the model's first edit, so both modes act on a file that no longer matches what they saw.

The built-in can only say:

> `Could not find the exact text in cart.ts. The old text must match exactly including all whitespace and newlines.`

No location, no current content — so the model guesses offsets (one run guessed 150 in a 100-line file), re-reads, and in the worst run spent 16 calls and 85,210 tokens without finishing. Here the same mistake costs one retry, because `E_STALE` prints the rows that changed along with their fresh anchors:

```
E_STALE: the line at 32k changed since you read it.
Retry with the fresh anchor printed below; no re-read is needed.
 pd7│  const fee = 4;
```

### Caveats, stated plainly

- n=5 per cell, one small model (`sensenova-6.8-flash-lite` behind a local gateway), 22- and 96-line files. A stronger model with better old-text reproduction will narrow every gap.
- The per-run spread is wide in the last row (built-in 12,657–85,210; plugin 9,212–10,195), so the totals above are medians, not means.
- One task was thrown out during development and re-cut: the prompt said "make the clamp 200 instead of 100", and the file contained two `100`s. The model picked the wrong one once in 34 runs and the assertion called it a failure even though the tool did what it was told. That is a test-design defect, not a tool result — the task now names the line (`if (scaled > 100)`) and prints the first before/after difference on failure.

## 3. Reproducing

```sh
npm run audit                 # table 1, needs no network
npm run ab --runs 5           # table 2, spends real tokens
npm run ab --task stale --mode ours --runs 3   # narrow to one cell
AB_DEBUG=outliers npm run ab  # keep the transcript of failures and >2-call runs
```

`npm run ab` reads `.testkey` (gitignored) for `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`. `scripts/stale.ts` is the A/B-only extension that injects the concurrent edit; it is not part of the published package.
