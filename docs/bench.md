# Benchmarks

Two measurements: what the tools cost in tokens (real tokenizer, real executions), and what a real model spends to finish a task (five tasks, five runs each). Both are reproducible from this repository. Everything here is a point estimate from a small sample — read the caveats before quoting a number.

The headline is in the [README](../README.md): **595 resident tokens against 454**, and **−22% total** across the five-task suite. The rest of this file is how those two numbers were made.

## 1. Resident prompt and payload

`npm run audit` tokenizes the tool definitions with `tiktoken` (`o200k`) and runs both tool pairs against a real temp file, so the argument and result counts come from actual calls, not from dividing characters by four.

The input is frozen: [`scripts/fixtures/bench.ts`](../scripts/fixtures/bench.ts), a 173-line file that is never compiled or imported. It used to be `src/read.ts`, which meant the baseline shifted every time that file was edited and the numbers below slowly stopped reproducing — measure against a file that does not move.

| | this plugin | built-in |
|---|---:|---:|
| resident prompt (read + edit) | **595** | 454 |
| `read`, 173-line file | 2,336 | 1,764 |
| `read`, 173-line file, `anchors: false` | 1,774 | 1,764 |
| `edit` args, one line | 47 | 71 |
| `edit` result | 79 (diff with new anchors) | 27 (no information) |

The 24-token difference on the arguments is the price of the protocol, and it is the one place this tool wins on a single call: the built-in has to send `oldText` — here a 100-character import line — while this one sends three characters.

Reading costs **+3.3 tokens per line**, because three characters plus `│` travel on every row. The row above it is the escape hatch: `read({anchors: false})` returns the plain shape, so all of that tax goes away when nothing will be edited — the remaining 10 tokens are the header, and the price is that those rows cannot be edited until they are read again with anchors. What the address buys is the round after a mistake:

| one-line edit | this plugin | built-in |
|---|---:|---:|
| trusted success, no look back | ≈2,460 | **≈1,860** |
| then re-read to verify | **≈2,460** | ≈3,620 |
| target line changed under you | **≈2,520** | ≈3,670 |

Anchor strings are hashes, so their token counts wobble by a couple; the figures are rounded. The break-even is one look back per three edits — which is what usually happens, because the built-in's success message is `Successfully replaced 1 block(s).` and its failure message is `Could not find the exact text...`, and neither tells the model anything.

### What the per-row address costs, and what the alternatives would

The reading tax deserves to be pinned against the shapes it is usually compared to. `npm run prefixes` renders [`scripts/fixtures/bench-74.sh`](../scripts/fixtures/bench-74.sh) — a 74-line shell script — five ways with the same tokenizer `npm run audit` uses:

| prefix shape (74 lines) | tokens | over plain | per line |
|---|---:|---:|---:|
| plain, what the built-in `read` serves | 591 | — | — |
| **this plugin: 3-char base32 + `│`** | **838** | **+247** | **3.31** |
| 5-char anchor + `│`, `edit-pro`'s shape | 901 | +310 | 4.19 |
| `line#hash:`, `pi-hashline-edit`'s shape | 917 | +326 | 4.41 |
| line numbers only | 762 | +171 | 2.31 |

The last three rows are simulations of those prefix *shapes* on this file, with made-up anchor strings: they price the shape, not another plugin's actual output. Three things follow.

- **Anchors are 29.5% of that read.** A 74-line file pays 247 tokens to make every row addressable; 500 lines pays about 1,655, not 3,000. That is the tax, not a constant: `anchors: false` declines it, at the cost of not being able to edit what was read that way.
- **Line numbers are the cheapest address there is, and they are not free.** A gutter of digits pays 2.31 tokens per row — 70% of what anchors cost — and the built-in `read` does not print one: `selectLinesFromBuffer` joins the lines and returns them. The built-in `edit` matches text, so "just use line numbers" is a different protocol, not a cheaper version of this one. What digits would save is roughly 1 token per line; what they cost is the failure mode this plugin exists for.
- **The other anchor plugins pay the same bill.** `pi-better-edit` prints a 4-character anchor and `│` on every row with no opt-out (it saves by reading fewer rows: `windows`, `outline`); `edit-pro` prints 5 characters per row and budgets three tokens for each `anchor│` unit; `pi-hashline-edit` prints `line#hash:` — a line number *and* a hash, the most expensive shape here — with a `raw` escape for plain content. Two let you decline anchors outright: `criogaid` (`read({anchors: false})`) and this plugin since 0.3.7, both documented as saving "about a third of the tokens", which is the 29.5% above; in both, the plain rows must be read again with anchors before they can be edited.

So the read-side tax is not an implementation accident: it is what this class of tool costs, and there is no version of it where a read is both cheap and immediately editable. Whether it pays for itself is the next section.

### Does a model take the plain read?

0.3.7 shipped `read({anchors: false})` with its reason in the parameter description. Real models did not notice it. `npm run probe:flags` asks three prompts against a 45-line file — two read-only, one edit — and records what the read calls carried:

| configuration | read-only runs that passed `anchors: false` | edit runs that read plain |
|---|---:|---:|
| schema description only | 0 / 10 | 0 / 2 |
| plus one `READ_GUIDELINES` line | 12 / 22 | 1 / 10 |
| the same sentence in `READ_DESCRIPTION` instead, no guideline | 2 / 12 | 0 / 6 |

Two models (`sensenova-6.8-flash-lite`, `deepseek-flash`), one run per prompt per round: these are counts from small samples, not rates with tight error bars (sensenova 7/12, deepseek 5/10). The direction is the finding — a parameter description is not where a model decides arguments; a line in the tool's always-on guidelines is. The single edit misfire is survivable by construction: a plain read serves no anchors, `E_UNKNOWN` says to read again, and that run still finished, one read later. Without the guideline the flag is never taken and its 17 tokens buy nothing.

A wording sweep along the same probe (2–3 rounds per arm, both models) looked for a better line. Adoption moved most when the condition named the act ("when you are only reading") *and* the price was on it ("1/3 cheaper"): 7 of 8 read-only runs — but that arm also read plain on 2 of 4 edit prompts, paying a second, anchored read. Adding "when in doubt, keep anchors" pulled adoption back down (2 of 4 on the same model); "unless you plan to edit" inverted the default and was worse on both axes (2 of 8, 2 of 4 misfires). No arm beat the shipped line on both adoption and misfires, so it stands.

| guideline wording | read-only took it | edit runs that read plain | tokens |
|---|---:|---:|---:|
| "pass anchors: false when you will not edit what you read" (shipped) | 12 / 22 | 1 / 10 | 15 |
| "…unless you plan to edit what you read" | 2 / 8 | 2 / 4 | 15 |
| "when you are only reading, pass anchors: false (1/3 cheaper)" | 7 / 8 | 2 / 4 | 19 |
| "when the user only asks about a file…" | 4 / 8 | 1 / 4 | 21 |
| shipped + "when in doubt, keep anchors" | 7 / 12 | 0 / 6 | 22 |
| "only reading (1/3 cheaper)" + "when in doubt" | 2 / 4 | 1 / 2 | 25 |

Counts, not rates; arms ran 4–22 read-only prompts, so differences of one or two are noise. The lesson is the axis, not the winner: naming the act buys adoption, a doubt clause buys safety, and the two trade against each other.

Where the sentence lives matters as much as what it says: moved into the read tool's own description (12 tokens, no guideline), it was taken in 2 of 12 read-only runs — reliably better than a parameter description and far below the guideline. `PROBE_DEBUG=1 npm run probe:flags` prints the turns that skipped the flag, and they split two ways. Most are silent defaults — "I'll read the file first." then `read({"path":"demo.ts"})`, no mention of anchors at all; the model never considered the argument. The rest pass `"anchors": true` on purpose, and at least one then cites the tag in its answer ("the function that schedules a retry is `fail` (line `c3j`)") — addresses are useful for pointing at lines, even when nothing is edited. Neither is a mistake the guideline can talk away; they are the reasons a read-only turn may still want anchors.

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

Re-measured 2026-12-13 just before 0.4.0, three runs per cell on pi 1.9.0 with the `.testkey` model: **40,942 → 33,837** (−7,104), 14/15 vs 15/15 correct. Fewer runs than the table above, so it confirms the shape rather than replacing the numbers: the four ordinary cells come out 1,067 dearer together (+5%), and the last row alone saves 6,894. The resident prompt has since grown 557 → 595 (+38, three field clarifications in 0.4.1/0.4.2); the suite has not been re-run, and 38 tokens × a handful of calls is far smaller than the deltas here.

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

### A second model, to test the obvious objection

The objection is fair: a small model is bad at reproducing old text, so it flatters an anchor tool. The same suite was therefore re-run against **`deepseek-flash`**, a stronger model, five runs per cell, same tasks (`npm run ab --runs 5`, `LLM_MODEL=deepseek-flash`). Means, as the script prints them:

| task | built-in | this plugin | |
|---|---:|---:|---|
| one line, 22-line file | **4,331** (1.8 calls, 4/5) | 5,102 (2.0, 5/5) | +771 |
| one line, 96-line file | 8,483 (3.0) | **6,645** (2.0) | **−1,838** |
| rename a symbol across the file | 6,372 (2.4) | **5,935** (2.0) | **−437** |
| delete one line | **4,692** (2.0) | 5,076 (2.0) | +384 |
| **target line changed after the read** | 18,453 (5.6, 5/5) | **9,534** (3.0, 5/5) | **−8,919** |
| total | 42,331 | **32,292** | **−10,039 (−24%)** |

Two things changed, and both matter:

1. **The strong model no longer fails the stale case.** It passed 5/5 — by spending 5.6 calls per run instead of 3.0. So the built-in's loss here is not correctness any more, it is *cost*: it has to guess, fail, re-read, and retry, and each of those turns re-sends the whole conversation. The anchor's advantage survives, it just changes character.
2. **Outside the stale case the two are a wash.** 23,878 against 22,758 tokens (−4.7%) across the four ordinary edits; the plugin loses on two single-line edits and wins on the 96-line and rename cases, mostly by needing one fewer call. All the headline saving (−8,919 of −10,039, or 89%) comes from the recovery cell.

That is the honest framing of this tool: **it is roughly the built-in at the same price on ordinary edits, and it is much cheaper when something has already gone wrong.** If your model never misses, you are paying a few hundred tokens per edit for insurance.

### Caveats, stated plainly

- n=5 per cell, two models (`sensenova-6.8-flash-lite` and `deepseek-flash`, both behind a local gateway), 22- and 96-line files. The sensenova table above is medians; the deepseek table is means, because that is what `scripts/ab.mjs` prints.
- The per-run spread is wide in the last row (sensenova built-in 12,657–85,210; plugin 9,212–10,195), so treat single runs as noise.
- One task was thrown out during development and re-cut: the prompt said "make the clamp 200 instead of 100", and the file contained two `100`s. The model picked the wrong one once in 34 runs and the assertion called it a failure even though the tool did what it was told. That is a test-design defect, not a tool result — the task now names the line (`if (scaled > 100)`) and prints the first before/after difference on failure.

## 3. Reproducing

```sh
npm run audit                 # table 1, needs no network
npm run prefixes              # the per-row prefix table, needs no network
npm run ab --runs 5           # table 2, spends real tokens
npm run ab --task stale --mode plugin --runs 3   # narrow to one cell
AB_DEBUG=outliers npm run ab  # keep the transcript of failures and >2-call runs
```

`npm run ab` reads `.testkey` (gitignored) for `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`. It runs the `pi` already installed as a dev dependency; set `PI_BIN` to point it elsewhere. `scripts/stale.ts` is the A/B-only extension that injects the concurrent edit; it is not part of the published package.

Round totals move by a token or two between runs: the temp directory's name is part of every path in the transcript, and it is random. Treat single-digit differences as noise, which is why the comparison above is stated per cell rather than as one total.
